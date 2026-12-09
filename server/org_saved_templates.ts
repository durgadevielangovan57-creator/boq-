/**
 * Company-owned SAVED templates for Finalize BOQ (kind 'boq') and Generate BOM (kind 'bom').
 * One NEW table (org_saved_templates), always under the company's organization_id.
 *
 *   GET    /boq-templates , /bom-templates        -> { templates } = company's own + shared (assigned) ones;
 *                                                    same name -> the company's own wins (no duplicates)
 *   POST   /boq-templates , /bom-templates        -> save (same name updates the company's own template)
 *   DELETE /boq-templates/:id , /bom-templates/:id -> deletes only the company's own template;
 *                                                    a shared one answers "shared, cannot be deleted"
 * "Applying" a template copies its config into the company's own version on the page, so the result
 * is the company's own data; removing a share later changes nothing there.
 */
import type { Request, Response } from "express";
import { pool } from "./db/client";
import { sharedSavedTemplates } from "./org_shared";

const newId = () => `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
let ready: Promise<boolean> | null = null;
function ensure(): Promise<boolean> {
    if (!ready) {
        ready = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_saved_templates (
           id TEXT PRIMARY KEY,
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           kind TEXT NOT NULL,
           name TEXT NOT NULL,
           config JSONB NOT NULL,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           UNIQUE (organization_id, kind, name)
         )`,
            )
            .then(() => true)
            .catch((e) => {
                console.error("[org-saved-templates] could not create table:", e?.message ?? e);
                ready = null;
                return false;
            });
    }
    return ready;
}

export async function handleOrgSavedTemplates(c: { orgId: number; method: string; path: string; req: Request; res: Response }): Promise<boolean> {
    const mm = c.path.match(/^\/(boq|bom)-templates(?:\/([^/]+))?$/);
    if (!mm) return false;
    const kind = mm[1];
    const id = mm[2] ? decodeURIComponent(mm[2]) : "";
    const { res, orgId, method: m } = c;
    if (!(await ensure())) {
        res.status(500).json({ message: "Template storage is not ready yet. Please try again." });
        return true;
    }

    if (m === "GET" && !id) {
        const own = (await pool.query(`SELECT id, name, config, created_at, updated_at FROM org_saved_templates WHERE organization_id = $1 AND kind = $2 ORDER BY name ASC`, [orgId, kind])).rows;
        const shared: any = await sharedSavedTemplates(orgId, `/${kind}-templates`);
        const names = new Set(own.map((r: any) => String(r.name).trim().toLowerCase()));
        const sharedRows = (shared?.templates ?? []).filter((t: any) => !names.has(String(t.name ?? "").trim().toLowerCase()));
        const all = [...own.map((r: any) => ({ ...r, shared: false })), ...sharedRows].sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
        res.json({ templates: all });
        return true;
    }

    if (m === "POST" && !id) {
        const name = typeof c.req.body?.name === "string" ? c.req.body.name.trim().slice(0, 150) : "";
        const config = c.req.body?.config;
        if (!name || !config || typeof config !== "object") {
            res.status(400).json({ message: "Name and config are required" });
            return true;
        }
        const r = await pool.query(
            `INSERT INTO org_saved_templates (id, organization_id, kind, name, config) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (organization_id, kind, name) DO UPDATE SET config = EXCLUDED.config, updated_at = now()
       RETURNING id`,
            [newId(), orgId, kind, name, JSON.stringify(config)],
        );
        res.json({ message: kind === "boq" ? "Template saved successfully" : "BOM Template saved successfully", id: r.rows[0]?.id });
        return true;
    }

    if (m === "DELETE" && id) {
        const r = await pool.query(`DELETE FROM org_saved_templates WHERE id = $1 AND organization_id = $2 AND kind = $3 RETURNING id`, [id, orgId, kind]);
        if (r.rows[0]) res.json({ message: "Template deleted" });
        else res.status(403).json({ message: "This template is shared with your company and cannot be edited or deleted.", code: "SHARED_READ_ONLY" });
        return true;
    }
    return false;
}