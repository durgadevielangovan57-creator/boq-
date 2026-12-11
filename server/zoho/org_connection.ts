/**
 * =====================================================================
 * PER-COMPANY ZOHO BOOKS CONNECTIONS (additive - nothing existing changes)
 * ---------------------------------------------------------------------
 * Each company (org_organizations row) can connect ITS OWN Zoho Books
 * login via OAuth. The refresh token is stored encrypted (AES-256-GCM)
 * in a NEW table, org_zoho_connections.
 *
 * HOW IT STAYS BACKWARD COMPATIBLE
 * - The existing global Zoho flow (env variables ZOHO_BOOKS_*) is left as
 *   is. token_service.ts / api_client.ts only switch to a company's own
 *   connection when code runs inside runWithZohoOrg(orgId, ...). Outside
 *   that wrapper (every existing route today) behavior is identical.
 * - AsyncLocalStorage carries the orgId, so the ~56 existing
 *   zohoApiRequest(...) call sites do not need to change.
 *
 * SECURITY
 * - Refresh tokens / client secret are never sent to the browser.
 * - Encryption key: ZOHO_TOKEN_ENC_KEY (>= 32 chars) in the server env.
 * =====================================================================
 */
import { AsyncLocalStorage } from "async_hooks";
import crypto from "crypto";
import { pool, query } from "../db/client";

// ---- Data centers ----------------------------------------------------
export const ZOHO_DATA_CENTERS: Record<string, { accounts: string; api: string; label: string }> = {
    in: { accounts: "https://accounts.zoho.in", api: "https://www.zohoapis.in", label: "India (.in)" },
    com: { accounts: "https://accounts.zoho.com", api: "https://www.zohoapis.com", label: "United States (.com)" },
    eu: { accounts: "https://accounts.zoho.eu", api: "https://www.zohoapis.eu", label: "Europe (.eu)" },
    "com.au": { accounts: "https://accounts.zoho.com.au", api: "https://www.zohoapis.com.au", label: "Australia (.com.au)" },
    jp: { accounts: "https://accounts.zoho.jp", api: "https://www.zohoapis.jp", label: "Japan (.jp)" },
    ca: { accounts: "https://accounts.zohocloud.ca", api: "https://www.zohoapis.ca", label: "Canada (.ca)" },
    sa: { accounts: "https://accounts.zoho.sa", api: "https://www.zohoapis.sa", label: "Saudi Arabia (.sa)" },
};

export function isValidDataCenter(dc: unknown): dc is string {
    return typeof dc === "string" && Object.prototype.hasOwnProperty.call(ZOHO_DATA_CENTERS, dc);
}

// ---- OAuth app (ONE Zoho API client owned by you; companies just authorize it) ----
export function getOAuthApp() {
    const clientId = process.env.ZOHO_OAUTH_CLIENT_ID || process.env.ZOHO_BOOKS_CLIENT_ID || "";
    const clientSecret = process.env.ZOHO_OAUTH_CLIENT_SECRET || process.env.ZOHO_BOOKS_CLIENT_SECRET || "";
    const frontend = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
    const redirectUri =
        process.env.ZOHO_OAUTH_REDIRECT_URI || (frontend ? `${frontend}/api/org/zoho/callback` : "");
    return { clientId, clientSecret, redirectUri };
}

// ---- Encryption -------------------------------------------------------
function encKey(): Buffer | null {
    const raw = process.env.ZOHO_TOKEN_ENC_KEY || "";
    if (raw.length < 32) return null;
    return crypto.createHash("sha256").update(raw).digest();
}

export function isEncryptionConfigured(): boolean {
    return encKey() !== null;
}

export function encryptSecret(plain: string): string {
    const key = encKey();
    if (!key) throw new Error("ZOHO_ENC_KEY_MISSING");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(stored: string): string {
    const key = encKey();
    if (!key) throw new Error("ZOHO_ENC_KEY_MISSING");
    const [v, ivB, tagB, dataB] = String(stored).split(":");
    if (v !== "v1" || !ivB || !tagB || !dataB) throw new Error("ZOHO_BAD_CIPHERTEXT");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64"));
    decipher.setAuthTag(Buffer.from(tagB, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(dataB, "base64")), decipher.final()]).toString("utf8");
}

// ---- Schema (NEW table only; created on demand) -----------------------
let schemaReady: Promise<boolean> | null = null;
export function ensureOrgZohoSchema(): Promise<boolean> {
    if (!schemaReady) {
        schemaReady = query(`
      CREATE TABLE IF NOT EXISTS org_zoho_connections (
        organization_id   INTEGER PRIMARY KEY REFERENCES org_organizations(id) ON DELETE CASCADE,
        data_center       TEXT NOT NULL DEFAULT 'in',
        zoho_org_id       TEXT,
        zoho_org_name     TEXT,
        refresh_token_enc TEXT NOT NULL,
        connected_by      INTEGER,
        connected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
            .then(() => true)
            .catch((err: any) => {
                console.warn("[org-zoho] Could not create org_zoho_connections:", err?.message || err);
                schemaReady = null;
                return false;
            });
    }
    return schemaReady;
}

// ---- Connection lookup -------------------------------------------------
export type OrgZohoConnection = {
    organizationId: number;
    dataCenter: string;
    zohoOrgId: string | null;
    zohoOrgName: string | null;
    refreshToken: string;
};

export async function getOrgZohoConnection(orgId: number): Promise<OrgZohoConnection | null> {
    if (!(await ensureOrgZohoSchema())) return null;
    const r = await query(
        `SELECT organization_id, data_center, zoho_org_id, zoho_org_name, refresh_token_enc
           FROM org_zoho_connections WHERE organization_id = $1`,
        [orgId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
        organizationId: row.organization_id,
        dataCenter: row.data_center,
        zohoOrgId: row.zoho_org_id,
        zohoOrgName: row.zoho_org_name,
        refreshToken: decryptSecret(row.refresh_token_enc),
    };
}

export async function saveOrgZohoConnection(args: {
    orgId: number;
    dataCenter: string;
    refreshToken: string;
    zohoOrgId: string | null;
    zohoOrgName: string | null;
    connectedBy: number | null;
}) {
    await ensureOrgZohoSchema();
    await pool.query(
        `INSERT INTO org_zoho_connections
           (organization_id, data_center, zoho_org_id, zoho_org_name, refresh_token_enc, connected_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (organization_id) DO UPDATE SET
           data_center = EXCLUDED.data_center,
           zoho_org_id = EXCLUDED.zoho_org_id,
           zoho_org_name = EXCLUDED.zoho_org_name,
           refresh_token_enc = EXCLUDED.refresh_token_enc,
           connected_by = EXCLUDED.connected_by,
           connected_at = NOW(),
           updated_at = NOW()`,
        [args.orgId, args.dataCenter, args.zohoOrgId, args.zohoOrgName, encryptSecret(args.refreshToken), args.connectedBy],
    );
    invalidateOrgZohoToken(args.orgId);
}

export async function deleteOrgZohoConnection(orgId: number) {
    await ensureOrgZohoSchema();
    await pool.query(`DELETE FROM org_zoho_connections WHERE organization_id = $1`, [orgId]);
    invalidateOrgZohoToken(orgId);
}

// ---- Per-company access tokens (cached per org, never shared across orgs) ----
const tokenCache = new Map<number, { token: string; expiresAt: number }>();
const inFlight = new Map<number, Promise<string>>();
const SAFETY_MARGIN_MS = 60 * 1000;

export function invalidateOrgZohoToken(orgId: number) {
    tokenCache.delete(orgId);
}

export async function getOrgZohoAccessToken(orgId: number): Promise<string> {
    const cached = tokenCache.get(orgId);
    if (cached && Date.now() < cached.expiresAt) return cached.token;

    let pending = inFlight.get(orgId);
    if (!pending) {
        pending = (async () => {
            const conn = await getOrgZohoConnection(orgId);
            if (!conn) throw new Error("ZOHO_NOT_CONNECTED");
            const app = getOAuthApp();
            if (!app.clientId || !app.clientSecret) throw new Error("ZOHO_NOT_CONFIGURED");
            const dc = ZOHO_DATA_CENTERS[conn.dataCenter] || ZOHO_DATA_CENTERS.in;

            const url = new URL("/oauth/v2/token", dc.accounts);
            url.searchParams.set("refresh_token", conn.refreshToken);
            url.searchParams.set("client_id", app.clientId);
            url.searchParams.set("client_secret", app.clientSecret);
            url.searchParams.set("grant_type", "refresh_token");

            const res = await fetch(url.toString(), { method: "POST" });
            const data: any = await res.json().catch(() => ({}));
            if (!res.ok || !data.access_token) {
                console.error("[org-zoho] token refresh failed for org", orgId, "status", res.status, "error:", data?.error || "unknown_error");
                throw new Error("ZOHO_AUTH_FAILED");
            }
            const ttl = Number(data.expires_in) || 3600;
            tokenCache.set(orgId, { token: data.access_token, expiresAt: Date.now() + ttl * 1000 - SAFETY_MARGIN_MS });
            return data.access_token as string;
        })().finally(() => inFlight.delete(orgId));
        inFlight.set(orgId, pending);
    }
    return pending;
}

// ---- Request-scoped company context ------------------------------------
const orgContext = new AsyncLocalStorage<{ orgId: number }>();

/** Run `fn` so every Zoho call inside it uses THIS company's own Zoho Books. */
export function runWithZohoOrg<T>(orgId: number, fn: () => Promise<T>): Promise<T> {
    return orgContext.run({ orgId }, fn);
}

/** null => legacy/global Zoho (exactly the behavior before this feature). */
export function getCurrentZohoOrgId(): number | null {
    return orgContext.getStore()?.orgId ?? null;
}

/** API domain + Zoho organization id for the current company context. */
export async function getCurrentOrgZohoTarget(): Promise<{ apiDomain: string; zohoOrgId: string } | null> {
    const orgId = getCurrentZohoOrgId();
    if (orgId === null) return null;
    const conn = await getOrgZohoConnection(orgId);
    if (!conn || !conn.zohoOrgId) throw new Error("ZOHO_NOT_CONNECTED");
    const dc = ZOHO_DATA_CENTERS[conn.dataCenter] || ZOHO_DATA_CENTERS.in;
    return { apiDomain: dc.api, zohoOrgId: conn.zohoOrgId };
}