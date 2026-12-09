/**
 * Super-admin tools to move PROJECT DETAILS (name, client, location, budget, GST, billing
 * address, project value) between the original BOQ side and a company.
 *   GET  /api/org/superadmin/cti-projects                 list original projects
 *   POST /api/org/superadmin/project-send/:orgId          body { projectId, sendAgain? }
 *   GET  /api/org/superadmin/project-export/:projectId    download a .json file
 *   POST /api/org/superadmin/project-import/:orgId        body { file, allowDuplicate? }
 *
 * Safety: the original boq_projects table is only READ (read-only transaction). Everything
 * is written to the company's own org_projects row. A send/import creates a new COPY.
 * Sending the same project to the same company twice asks for confirmation first.
 * BOQ items, BOM, POs and invoices are NOT part of this step.
 */
import type { Express, RequestHandler, Response } from "express";
import { pool } from "./db/client";
import { readSql } from "./org_shared";
import { removeCompanyProject } from "./org_project_cleanup";
import { cleanBomPayload, ensureBoqTables, importBom, type BomPayload } from "./org_boq";

type Helpers = {
    requireSuperAdmin: RequestHandler[];
    handle: (fn: (req: any, res: Response) => Promise<void>) => RequestHandler;
    sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
};

const FORMAT = "boq-project-details";

const pick = (row: Record<string, any>, ...names: string[]) => {
    for (const n of names) {
        const hit = Object.keys(row).find((k) => k.toLowerCase() === n.toLowerCase());
        if (hit && row[hit] != null && row[hit] !== "") return row[hit];
    }
    return null;
};
const txt = (v: unknown, max = 255) => (v == null ? "" : String(v).trim().slice(0, max));
const money = (v: unknown): number | null => {
    const raw = txt(v, 40).replace(/[,\s₹]/g, "");
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n < 1e13 ? n : null;
};

type Details = { name: string; client: string; location: string; clientAddress: string; gstNo: string; budget: number | null; projectValue: number | null };

const toDetails = (row: Record<string, any>): Details => ({
    name: txt(pick(row, "name")),
    client: txt(pick(row, "client", "client_name")),
    location: txt(pick(row, "location"), 500),
    clientAddress: txt(pick(row, "client_address", "billing_address", "clientAddress"), 500),
    gstNo: txt(pick(row, "gst_no", "gstNo"), 30),
    budget: money(pick(row, "budget", "target_budget")),
    projectValue: money(pick(row, "project_value", "projectValue")),
});

let tableReady: Promise<boolean> | null = null;
function ensureTransferTable() {
    if (!tableReady) {
        tableReady = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_project_transfers (
           id SERIAL PRIMARY KEY,
           source_project_id TEXT NOT NULL,
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           org_project_id INTEGER,
           sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
            )
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_project_transfers_src ON org_project_transfers (source_project_id, organization_id)`))
            .then(() => true)
            .catch((err) => {
                console.error("[org-projects] could not create org_project_transfers:", err?.message ?? err);
                tableReady = null;
                return false;
            });
    }
    return tableReady;
}

async function insertCompanyProject(client: any, orgId: number, createdBy: number | null, d: Details) {
    const r = await client.query(
        `INSERT INTO org_projects (organization_id, name, client, gst_no, location, billing_address, target_budget, project_value, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [orgId, d.name, d.client, d.gstNo, d.location, d.clientAddress, d.budget, d.projectValue, createdBy],
    );
    return r.rows[0].id as number;
}

/** Reads one original project's BOM versions + items (read-only). Archived/trashed ones are left out. */
async function readOriginalBom(projectId: string): Promise<BomPayload> {
    let hiddenV = new Set<string>();
    let hiddenI = new Set<string>();
    try {
        const { archiveService } = await import("./archive_service");
        const [av, tv, ai, ti] = await Promise.all([
            archiveService.getArchivedItemIds("boq_versions"),
            archiveService.getTrashedItemIds("boq_versions"),
            archiveService.getArchivedItemIds("boq_items"),
            archiveService.getTrashedItemIds("boq_items"),
        ]);
        hiddenV = new Set([...av, ...tv].map(String));
        hiddenI = new Set([...ai, ...ti].map(String));
    } catch {
        /* no archive info: copy everything */
    }
    const vers = (
        await readSql(`SELECT id::text AS id, version_number, column_config, category_order, last_template_snapshot FROM boq_versions WHERE project_id::text = $1 AND type = 'bom' ORDER BY version_number`, [projectId])
    ).filter((v: any) => !hiddenV.has(v.id));
    const out: BomPayload = { versions: [] };
    for (const v of vers) {
        const items = (
            await readSql(`SELECT id::text AS id, estimator, table_data, sort_order FROM boq_items WHERE version_id = $1 AND user_added = true ORDER BY sort_order ASC, created_at ASC`, [v.id])
        ).filter((it: any) => !hiddenI.has(it.id));
        out.versions.push({
            version_number: v.version_number,
            column_config: v.column_config,
            category_order: v.category_order,
            last_template_snapshot: v.last_template_snapshot,
            items: items.map((it: any) => ({ estimator: String(it.estimator ?? ""), table_data: typeof it.table_data === "string" ? JSON.parse(it.table_data) : (it.table_data ?? {}), sort_order: it.sort_order })),
        });
    }
    return out;
}

export function registerOrgProjectRoutes(app: Express, { requireSuperAdmin, handle, sendApiError }: Helpers): void {
    const orgOf = async (req: any, res: Response) => {
        const orgId = Number(req.params.orgId);
        if (!Number.isInteger(orgId) || orgId <= 0) {
            sendApiError(res, 400, "VALIDATION_ERROR", "Invalid company.");
            return null;
        }
        const org = (await pool.query(`SELECT id, name FROM org_organizations WHERE id = $1`, [orgId])).rows[0];
        if (!org) {
            sendApiError(res, 404, "NOT_FOUND", "Company not found.");
            return null;
        }
        const admin = (await pool.query(`SELECT id FROM org_users WHERE organization_id = $1 AND role = 'admin' ORDER BY id LIMIT 1`, [orgId])).rows[0];
        return { orgId, name: org.name as string, adminId: (admin?.id ?? null) as number | null };
    };

    const loadSource = async (projectId: string) => {
        const rows = await readSql(`SELECT to_jsonb(p) AS r FROM boq_projects p WHERE p.id::text = $1`, [projectId]);
        return rows[0]?.r as Record<string, any> | undefined;
    };

    app.get("/api/org/superadmin/cti-projects", ...requireSuperAdmin, handle(async (_req, res) => {
        const rows = await readSql(`SELECT to_jsonb(p) AS r FROM boq_projects p ORDER BY p.created_at DESC NULLS LAST`);
        res.json({
            projects: rows.map((x: any) => ({
                id: String(pick(x.r, "id")),
                name: txt(pick(x.r, "name")),
                client: txt(pick(x.r, "client", "client_name")),
                location: txt(pick(x.r, "location"), 120),
                status: txt(pick(x.r, "status"), 40),
            })),
        });
    }));

    app.get("/api/org/superadmin/project-export/:projectId", ...requireSuperAdmin, handle(async (req, res) => {
        const src = await loadSource(String(req.params.projectId));
        if (!src) {
            sendApiError(res, 404, "NOT_FOUND", "Project not found.");
            return;
        }
        const d = toDetails(src);
        const safe = d.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
        res.setHeader("Content-Disposition", `attachment; filename="project-${safe}.json"`);
        const payload: Record<string, unknown> = { format: FORMAT, version: 1, exportedAt: new Date().toISOString(), project: d };
        if (String(req.query.includeBom ?? "") === "1") payload.bom = await readOriginalBom(String(req.params.projectId));
        res.json(payload);
    }));

    app.post("/api/org/superadmin/project-send/:orgId", ...requireSuperAdmin, handle(async (req, res) => {
        const org = await orgOf(req, res);
        if (!org) return;
        const projectId = txt(req.body?.projectId, 100);
        const src = projectId ? await loadSource(projectId) : undefined;
        if (!src) {
            sendApiError(res, 404, "NOT_FOUND", "Project not found.");
            return;
        }
        const d = toDetails(src);
        if (!d.name) {
            sendApiError(res, 400, "VALIDATION_ERROR", "The project has no name.");
            return;
        }
        if (!(await ensureTransferTable())) {
            sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the transfer table.");
            return;
        }
        const already = (await pool.query(`SELECT sent_at FROM org_project_transfers WHERE source_project_id = $1 AND organization_id = $2 ORDER BY id DESC LIMIT 1`, [projectId, org.orgId])).rows[0];
        if (already && req.body?.sendAgain !== true) {
            sendApiError(res, 409, "ALREADY_SENT", `This project was already sent to ${org.name}. Send again to create another copy.`, { sentAt: already.sent_at });
            return;
        }
        const includeBom = req.body?.includeBom === true;
        let bomCopy: BomPayload | null = null;
        if (includeBom) {
            if (!(await ensureBoqTables())) {
                sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the BOM tables.");
                return;
            }
            bomCopy = await readOriginalBom(projectId); // read-only, finished before any write starts
        }
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            const newId = await insertCompanyProject(client, org.orgId, org.adminId, d);
            await client.query(`INSERT INTO org_project_transfers (source_project_id, organization_id, org_project_id) VALUES ($1, $2, $3)`, [projectId, org.orgId, newId]);
            const bomResult = bomCopy ? await importBom(client, org.orgId, String(newId), { name: d.name, client: d.client, location: d.location }, bomCopy) : null;
            await client.query("COMMIT");
            console.log(`[org-projects] sent project ${projectId} to org=${org.orgId} as org_project=${newId}`, bomResult ?? "");
            res.json({ ok: true, company: org.name, project: d.name, bom: bomResult, originalDataChanged: false });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    }));

    app.post("/api/org/superadmin/project-import/:orgId", ...requireSuperAdmin, handle(async (req, res) => {
        const org = await orgOf(req, res);
        if (!org) return;
        const file = req.body?.file;
        if (!file || file.format !== FORMAT || file.version !== 1 || typeof file.project !== "object" || file.project === null) {
            sendApiError(res, 400, "BAD_FILE", "This is not a valid project file exported from here.");
            return;
        }
        const d = toDetails(file.project);
        if (!d.name) {
            sendApiError(res, 400, "BAD_FILE", "The file has no project name.");
            return;
        }
        let bom: BomPayload | null = null;
        if (file.bom !== undefined && file.bom !== null) {
            const checked = cleanBomPayload(file.bom);
            if (!checked.ok) {
                sendApiError(res, 400, "BAD_FILE", checked.message);
                return;
            }
            if (!(await ensureBoqTables())) {
                sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the BOM tables.");
                return;
            }
            bom = checked.bom;
        }
        const dup = (
            await pool.query(`SELECT 1 FROM org_projects WHERE organization_id = $1 AND LOWER(name) = LOWER($2) AND LOWER(COALESCE(client,'')) = LOWER($3) LIMIT 1`, [org.orgId, d.name, d.client])
        ).rows[0];
        if (dup && req.body?.allowDuplicate !== true) {
            sendApiError(res, 409, "ALREADY_EXISTS", `${org.name} already has a project "${d.name}" for this client. Import again to create another copy.`);
            return;
        }
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            const newId = await insertCompanyProject(client, org.orgId, org.adminId, d);
            const bomResult = bom ? await importBom(client, org.orgId, String(newId), { name: d.name, client: d.client, location: d.location }, bom) : null;
            await client.query("COMMIT");
            console.log(`[org-projects] imported project file into org=${org.orgId}`, bomResult ?? "");
            res.json({ ok: true, company: org.name, project: d.name, bom: bomResult });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    }));
    // Which companies received a copy of this original project (also shows accidental double sends)
    app.get("/api/org/superadmin/project-transfers/:projectId", ...requireSuperAdmin, handle(async (req, res) => {
        if (!(await ensureTransferTable())) {
            sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the transfer table.");
            return;
        }
        const rows = (
            await pool.query(
                `SELECT t.id, t.organization_id, o.name AS company, t.org_project_id, t.sent_at, (p.id IS NOT NULL) AS project_exists
           FROM org_project_transfers t
           JOIN org_organizations o ON o.id = t.organization_id
           LEFT JOIN org_projects p ON p.id = t.org_project_id AND p.organization_id = t.organization_id
          WHERE t.source_project_id = $1
          ORDER BY t.id DESC`,
                [String(req.params.projectId)],
            )
        ).rows;
        res.json({ transfers: rows.map((r: any) => ({ id: r.id, orgId: r.organization_id, company: r.company, orgProjectId: r.org_project_id, sentAt: r.sent_at, projectExists: r.project_exists })) });
    }));

    // Remove ONE sent copy from the company (its BOM and draft POs go with it; approved POs are kept)
    app.delete("/api/org/superadmin/project-transfers/:transferId", ...requireSuperAdmin, handle(async (req, res) => {
        if (!(await ensureTransferTable())) {
            sendApiError(res, 500, "SETUP_FAILED", "Could not prepare the transfer table.");
            return;
        }
        const t = (await pool.query(`SELECT id, organization_id, org_project_id FROM org_project_transfers WHERE id = $1`, [Number(req.params.transferId)])).rows[0];
        if (!t) {
            sendApiError(res, 404, "NOT_FOUND", "This record was not found (it may already be removed).");
            return;
        }
        const r = t.org_project_id ? await removeCompanyProject(t.organization_id, Number(t.org_project_id)) : null;
        await pool.query(`DELETE FROM org_project_transfers WHERE id = $1`, [t.id]);
        res.json({ ok: true, removed: r, originalDataChanged: false });
    }));
}