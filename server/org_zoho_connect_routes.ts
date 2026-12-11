/**
 * Company-side "Connect my Zoho Books" (each company uses ITS OWN Zoho login).
 *   GET  /api/org/zoho/status          -> connection state for the logged-in company
 *   POST /api/org/zoho/connect         -> { dataCenter } returns { url } to send the admin to Zoho
 *   GET  /api/org/zoho/callback        -> Zoho redirects here (validated with a signed state)
 *   GET  /api/org/zoho/organizations   -> Zoho Books organizations on the connected login
 *   POST /api/org/zoho/organization    -> { zohoOrgId } choose which Zoho Books organization to use
 *   POST /api/org/zoho/disconnect      -> forget the company's Zoho connection
 *
 * Only NEW table org_zoho_connections is touched. Existing global Zoho routes are not changed.
 */
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { query } from "./db/client";
import { planHasFeature, isPlanId } from "../shared/plans";
import {
    ZOHO_DATA_CENTERS,
    deleteOrgZohoConnection,
    ensureOrgZohoSchema,
    getOAuthApp,
    getOrgZohoAccessToken,
    getOrgZohoConnection,
    isEncryptionConfigured,
    isValidDataCenter,
    saveOrgZohoConnection,
} from "./zoho/org_connection";

type Helpers = {
    secret: string;
    requireOrg: RequestHandler;
    requireOrgAdmin: (req: Request, res: Response, next: NextFunction) => void;
    handle: (fn: (req: any, res: Response) => Promise<void>) => RequestHandler;
    sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
};

type StatePayload = { purpose: "zoho-connect"; organizationId: number; userId: number; dc: string; nonce: string };

const SCOPES = "ZohoBooks.fullaccess.all";

async function listZohoOrganizations(orgId: number, dataCenter: string) {
    const token = await getOrgZohoAccessToken(orgId);
    const dc = ZOHO_DATA_CENTERS[dataCenter] || ZOHO_DATA_CENTERS.in;
    const res = await fetch(`${dc.api}/books/v3/organizations`, {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("ZOHO_ORG_LIST_FAILED");
    return (data.organizations || []).map((o: any) => ({
        zohoOrgId: String(o.organization_id),
        name: String(o.name || o.organization_id),
    })) as { zohoOrgId: string; name: string }[];
}

export function registerOrgZohoConnectRoutes(
    app: Express,
    { secret, requireOrg, requireOrgAdmin, handle, sendApiError }: Helpers,
): void {
    const frontendBase = () => (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
    const backTo = (res: Response, status: string) => res.redirect(`${frontendBase()}/org/zoho?zoho=${encodeURIComponent(status)}`);

    app.get("/api/org/zoho/status", requireOrg, handle(async (_req, res) => {
        const org = res.locals.org;
        const planRow = (await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [org.organizationId])).rows[0];
        const planId = planRow?.plan_id;
        const planAllows = isPlanId(planId) && planHasFeature(planId, "zohoSync");

        let row: any = null;
        if (await ensureOrgZohoSchema()) {
            row = (await query(
                `SELECT data_center, zoho_org_id, zoho_org_name, connected_at
                   FROM org_zoho_connections WHERE organization_id = $1`,
                [org.organizationId],
            )).rows[0];
        }
        const app_ = getOAuthApp();
        res.json({
            planAllows,
            serverConfigured: Boolean(app_.clientId && app_.clientSecret && app_.redirectUri && isEncryptionConfigured()),
            connected: Boolean(row?.zoho_org_id),
            pendingOrganizationChoice: Boolean(row && !row.zoho_org_id),
            dataCenter: row?.data_center ?? null,
            zohoOrgId: row?.zoho_org_id ?? null,
            zohoOrgName: row?.zoho_org_name ?? null,
            connectedAt: row?.connected_at ?? null,
            isAdmin: org.role === "admin",
            dataCenters: Object.entries(ZOHO_DATA_CENTERS).map(([id, v]) => ({ id, label: v.label })),
        });
    }));

    app.post("/api/org/zoho/connect", requireOrg, requireOrgAdmin, handle(async (req, res) => {
        const org = res.locals.org;
        const planRow = (await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [org.organizationId])).rows[0];
        if (!(isPlanId(planRow?.plan_id) && planHasFeature(planRow.plan_id, "zohoSync"))) {
            sendApiError(res, 403, "FEATURE_NOT_AVAILABLE", "Zoho Books sync is not available on your current plan.");
            return;
        }
        const { clientId, clientSecret, redirectUri } = getOAuthApp();
        if (!clientId || !clientSecret || !redirectUri || !isEncryptionConfigured()) {
            sendApiError(res, 503, "ZOHO_NOT_CONFIGURED", "Zoho connection is not set up on the server yet. Please contact support.");
            return;
        }
        const dc = req.body?.dataCenter;
        if (!isValidDataCenter(dc)) {
            sendApiError(res, 400, "VALIDATION_ERROR", "Choose a valid Zoho data center.");
            return;
        }
        const state = jwt.sign(
            {
                purpose: "zoho-connect",
                organizationId: org.organizationId,
                userId: org.userId,
                dc,
                nonce: crypto.randomBytes(8).toString("hex"),
            } satisfies StatePayload,
            secret,
            { expiresIn: "10m" },
        );
        const url = new URL("/oauth/v2/auth", ZOHO_DATA_CENTERS[dc].accounts);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("client_id", clientId);
        url.searchParams.set("scope", SCOPES);
        url.searchParams.set("redirect_uri", redirectUri);
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
        url.searchParams.set("state", state);
        res.json({ url: url.toString() });
    }));

    // Browser redirect from Zoho: no Authorization header, so trust only the signed state.
    app.get("/api/org/zoho/callback", async (req: Request, res: Response) => {
        try {
            if (typeof req.query.error === "string") return backTo(res, "denied");
            const code = typeof req.query.code === "string" ? req.query.code : "";
            const stateToken = typeof req.query.state === "string" ? req.query.state : "";
            let state: StatePayload;
            try {
                state = jwt.verify(stateToken, secret) as StatePayload;
            } catch {
                return backTo(res, "invalid_state");
            }
            if (state.purpose !== "zoho-connect" || !code || !isValidDataCenter(state.dc)) return backTo(res, "invalid_state");

            // Zoho tells us which data center the login actually lives in.
            const accountsServer = typeof req.query["accounts-server"] === "string" ? req.query["accounts-server"].replace(/\/+$/, "") : "";
            const detected = Object.entries(ZOHO_DATA_CENTERS).find(([, v]) => v.accounts === accountsServer)?.[0];
            const dcId = detected || state.dc;
            const dc = ZOHO_DATA_CENTERS[dcId];

            const { clientId, clientSecret, redirectUri } = getOAuthApp();
            const tokenUrl = new URL("/oauth/v2/token", dc.accounts);
            tokenUrl.searchParams.set("grant_type", "authorization_code");
            tokenUrl.searchParams.set("client_id", clientId);
            tokenUrl.searchParams.set("client_secret", clientSecret);
            tokenUrl.searchParams.set("redirect_uri", redirectUri);
            tokenUrl.searchParams.set("code", code);
            const tokenRes = await fetch(tokenUrl.toString(), { method: "POST" });
            const tokenData: any = await tokenRes.json().catch(() => ({}));
            if (!tokenRes.ok || !tokenData.refresh_token || !tokenData.access_token) {
                console.error("[org-zoho] code exchange failed. status:", tokenRes.status, "error:", tokenData?.error || "unknown_error");
                return backTo(res, "exchange_failed");
            }

            // Which Zoho Books organization(s) does this login have?
            const orgRes = await fetch(`${dc.api}/books/v3/organizations`, {
                headers: { Authorization: `Zoho-oauthtoken ${tokenData.access_token}` },
            });
            const orgData: any = await orgRes.json().catch(() => ({}));
            const orgs: any[] = orgRes.ok ? orgData.organizations || [] : [];
            if (orgs.length === 0) return backTo(res, "no_organization");

            const single = orgs.length === 1 ? orgs[0] : null;
            await saveOrgZohoConnection({
                orgId: state.organizationId,
                dataCenter: dcId,
                refreshToken: tokenData.refresh_token,
                zohoOrgId: single ? String(single.organization_id) : null,
                zohoOrgName: single ? String(single.name || "") : null,
                connectedBy: state.userId,
            });
            return backTo(res, single ? "connected" : "choose_organization");
        } catch (err) {
            console.error("[org-zoho] callback failed:", err);
            return backTo(res, "error");
        }
    });

    app.get("/api/org/zoho/organizations", requireOrg, requireOrgAdmin, handle(async (_req, res) => {
        const orgId = res.locals.org.organizationId;
        const conn = await getOrgZohoConnection(orgId);
        if (!conn) {
            sendApiError(res, 404, "ZOHO_NOT_CONNECTED", "Zoho Books is not connected.");
            return;
        }
        res.json({ organizations: await listZohoOrganizations(orgId, conn.dataCenter) });
    }));

    app.post("/api/org/zoho/organization", requireOrg, requireOrgAdmin, handle(async (req, res) => {
        const orgId = res.locals.org.organizationId;
        const conn = await getOrgZohoConnection(orgId);
        if (!conn) {
            sendApiError(res, 404, "ZOHO_NOT_CONNECTED", "Zoho Books is not connected.");
            return;
        }
        const wanted = String(req.body?.zohoOrgId ?? "");
        const match = (await listZohoOrganizations(orgId, conn.dataCenter)).find((o) => o.zohoOrgId === wanted);
        if (!match) {
            sendApiError(res, 400, "VALIDATION_ERROR", "That Zoho Books organization is not on your connected login.");
            return;
        }
        await saveOrgZohoConnection({
            orgId,
            dataCenter: conn.dataCenter,
            refreshToken: conn.refreshToken,
            zohoOrgId: match.zohoOrgId,
            zohoOrgName: match.name,
            connectedBy: res.locals.org.userId,
        });
        res.json({ ok: true });
    }));

    app.post("/api/org/zoho/disconnect", requireOrg, requireOrgAdmin, handle(async (_req, res) => {
        const orgId = res.locals.org.organizationId;
        try {
            const conn = await getOrgZohoConnection(orgId);
            if (conn) {
                const dc = ZOHO_DATA_CENTERS[conn.dataCenter] || ZOHO_DATA_CENTERS.in;
                const url = new URL("/oauth/v2/token/revoke", dc.accounts);
                url.searchParams.set("token", conn.refreshToken);
                await fetch(url.toString(), { method: "POST" }).catch(() => undefined); // best effort
            }
        } catch {
            /* still disconnect locally */
        }
        await deleteOrgZohoConnection(orgId);
        res.json({ ok: true });
    }));
}