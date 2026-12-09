/**
 * Super-admin controls for the shared catalog (see org_shared.ts).
 *   GET  /api/org/superadmin/companies                 -> companies + what each has shared + own counts
 *   POST /api/org/superadmin/share/:orgId/assign       body { kinds: ["materials", ...] }
 *   POST /api/org/superadmin/share/:orgId/unassign     body { kinds: ["materials", ...] }
 * Assign / unassign only add or remove tiny flag rows. No catalog data is copied or deleted.
 */
import type { Express, RequestHandler, Response } from "express";
import { pool } from "./db/client";
import { ensureSharedTable, originalCounts, SHARE_KINDS, type ShareKind } from "./org_shared";

type Helpers = {
    requireSuperAdmin: RequestHandler[];
    handle: (fn: (req: any, res: Response) => Promise<void>) => RequestHandler;
    sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
};

export function registerOrgShareRoutes(app: Express, { requireSuperAdmin, handle, sendApiError }: Helpers): void {
    app.get("/api/org/superadmin/companies", ...requireSuperAdmin, handle(async (_req, res) => {
        if (!(await ensureSharedTable())) {
            sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the sharing table.");
            return;
        }
        const found = await pool.query(
            `SELECT o.id, o.name AS "companyName", o.plan_id AS "planId",
              (SELECT COUNT(*)::int FROM org_categories x WHERE x.organization_id = o.id) AS categories,
              (SELECT COUNT(*)::int FROM org_shops x WHERE x.organization_id = o.id) AS shops,
              (SELECT COUNT(*)::int FROM org_materials x WHERE x.organization_id = o.id) AS materials,
              (SELECT COUNT(*)::int FROM org_products x WHERE x.organization_id = o.id) AS products,
              0 AS templates, 0 AS boq_templates, 0 AS bom_templates, 0 AS vendor_categories,
              COALESCE((SELECT array_agg(s.kind) FROM org_shared_catalog s WHERE s.organization_id = o.id), '{}') AS shared
         FROM org_organizations o ORDER BY o.id DESC`,
        );
        res.json({ companies: found.rows, original: await originalCounts() });
    }));

    const change = (assign: boolean) =>
        handle(async (req, res) => {
            const orgId = Number(req.params.orgId);
            if (!Number.isInteger(orgId) || orgId <= 0) {
                sendApiError(res, 400, "VALIDATION_ERROR", "Invalid company.");
                return;
            }
            const kinds = (Array.isArray(req.body?.kinds) ? req.body.kinds : []).filter((k: any): k is ShareKind =>
                (SHARE_KINDS as readonly string[]).includes(k),
            );
            if (kinds.length === 0) {
                sendApiError(res, 400, "NOTHING_SELECTED", "Choose at least one kind of data to share.");
                return;
            }
            const org = (await pool.query(`SELECT id, name FROM org_organizations WHERE id = $1`, [orgId])).rows[0];
            if (!org) {
                sendApiError(res, 404, "NOT_FOUND", "Company not found.");
                return;
            }
            if (!(await ensureSharedTable())) {
                sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the sharing table.");
                return;
            }
            if (assign) {
                await pool.query(
                    `INSERT INTO org_shared_catalog (organization_id, kind)
           SELECT $1, k FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING`,
                    [orgId, kinds],
                );
            } else {
                await pool.query(`DELETE FROM org_shared_catalog WHERE organization_id = $1 AND kind = ANY($2::text[])`, [orgId, kinds]);
            }
            console.log(`[org-share] ${assign ? "assigned" : "removed"} ${kinds.join(",")} for org=${orgId}`);
            res.json({ ok: true, company: org.name, [assign ? "assigned" : "removed"]: kinds, dataCopiedOrDeleted: false });
        });

    app.post("/api/org/superadmin/share/:orgId/assign", ...requireSuperAdmin, change(true));
    app.post("/api/org/superadmin/share/:orgId/unassign", ...requireSuperAdmin, change(false));
}