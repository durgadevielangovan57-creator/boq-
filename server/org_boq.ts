/**
 * Company-side BOM (Generate BOM) storage: versions and items, always under the company's
 * organization_id. Two NEW tables, created automatically the first time they are needed.
 * Nothing here touches the original boq_versions / boq_items tables.
 *
 * Covered: list/create/update/delete versions, load / add / batch-add / edit / delete /
 * reorder items. Not covered yet: approvals, rate-change requests, comments, sketch links,
 * history log, BOQ finalize and POs.
 */
import { pool } from "./db/client";

let ready: Promise<boolean> | null = null;
export function ensureBoqTables(): Promise<boolean> {
    if (!ready) {
        ready = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_boq_versions (
           id TEXT PRIMARY KEY,
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           project_id TEXT NOT NULL,
           project_name TEXT,
           project_client TEXT,
           project_location TEXT,
           version_number INTEGER NOT NULL,
           status TEXT NOT NULL DEFAULT 'draft',
           type TEXT NOT NULL DEFAULT 'bom',
           is_locked BOOLEAN NOT NULL DEFAULT FALSE,
           is_last_final BOOLEAN NOT NULL DEFAULT FALSE,
           is_disabled BOOLEAN NOT NULL DEFAULT FALSE,
           is_boq_submission BOOLEAN NOT NULL DEFAULT FALSE,
           column_config JSONB,
           category_order JSONB,
           last_template_snapshot JSONB,
           project_value TEXT,
           source_version_id TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           UNIQUE (organization_id, project_id, type, version_number)
         )`,
            )
            .then(() =>
                pool.query(
                    `CREATE TABLE IF NOT EXISTS org_boq_items (
             id TEXT PRIMARY KEY,
             organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
             project_id TEXT NOT NULL,
             version_id TEXT NOT NULL,
             estimator TEXT NOT NULL,
             table_data JSONB NOT NULL,
             sort_order INTEGER NOT NULL DEFAULT 0,
             copied_from_item_id TEXT,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
                ),
            )
            .then(() =>
                pool.query(
                    `ALTER TABLE org_boq_versions
             ADD COLUMN IF NOT EXISTS final_budget NUMERIC,
             ADD COLUMN IF NOT EXISTS final_revenue NUMERIC,
             ADD COLUMN IF NOT EXISTS final_profit NUMERIC,
             ADD COLUMN IF NOT EXISTS final_margin NUMERIC,
             ADD COLUMN IF NOT EXISTS is_cleared BOOLEAN NOT NULL DEFAULT FALSE,
             ADD COLUMN IF NOT EXISTS rejection_reason TEXT`,
                ),
            )
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_boq_versions_proj ON org_boq_versions (organization_id, project_id)`))
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_boq_items_ver ON org_boq_items (organization_id, version_id)`))
            .then(() => true)
            .catch((err) => {
                console.error("[org-boq] could not create tables:", err?.message ?? err);
                ready = null;
                return false;
            });
    }
    return ready;
}

const newId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
const STATUSES = ["draft", "submitted", "pending_approval", "approved", "rejected", "edit_requested"];
const asJson = (v: unknown) => (v == null ? null : JSON.stringify(v));
const parseTd = (v: any) => {
    if (typeof v === "string") {
        try {
            return JSON.parse(v);
        } catch {
            return {};
        }
    }
    return v ?? {};
};

const VERSION_COLS = `id, project_id, project_name, project_client, project_location, version_number, status, type,
  is_locked, is_last_final, is_disabled, is_boq_submission, last_template_snapshot, created_at, updated_at,
  category_order, source_version_id, final_budget, final_revenue, final_profit, final_margin, is_cleared, rejection_reason, project_value, FALSE AS linked, NULL::text AS linked_sketch_plan_id`;

async function ownVersion(orgId: number, versionId: string) {
    const r = await pool.query(`SELECT id, project_id, status, is_locked FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [versionId, orgId]);
    return r.rows[0] as { id: string; project_id: string; status: string; is_locked: boolean } | undefined;
}
const frozen = (v: { status: string; is_locked: boolean }) => v.is_locked || ["approved", "submitted", "pending_approval"].includes(v.status);
const LOCKED_MSG = "This version is locked or approved. Request an edit before changing items.";

export async function listVersions(orgId: number, projectId: string, type?: string, excludeApproved?: boolean) {
    if (!(await ensureBoqTables())) return [];
    const params: any[] = [orgId, projectId];
    let q = `SELECT ${VERSION_COLS} FROM org_boq_versions WHERE organization_id = $1 AND project_id = $2`;
    if (type) {
        params.push(type);
        q += ` AND type = $${params.length}`;
    }
    if (excludeApproved) q += ` AND status != 'approved'`;
    q += ` ORDER BY version_number DESC`;
    return (await pool.query(q, params)).rows;
}

export async function createVersion(orgId: number, body: Record<string, any>) {
    const projectId = String(body.project_id ?? "").trim();
    const type = body.type === "boq" ? "boq" : "bom";
    if (!projectId) return { ok: false as const, status: 400, message: "project_id is required" };
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet. Please try again." };
    const proj = (
        await pool.query(`SELECT name, client, location FROM org_projects WHERE organization_id = $1 AND id::text = $2`, [orgId, projectId])
    ).rows[0];
    if (!proj) return { ok: false as const, status: 404, message: "Project not found" };

    // OPTIONAL (Finalize BOQ only): link the new BOQ version to a specific BOM version of this company.
    let linkedBomId: string | null = null;
    let linkedBomItemIds: Set<string> | null = null;
    let effectiveLinkId: string | null = body.link_bom_version_id ? String(body.link_bom_version_id) : null;
    if (!effectiveLinkId && type === "boq" && body.copy_from_version) {
        // AUTOMATIC: a BOQ created from a BOQ that is linked to a BOM version keeps that BOM link.
        const src = (await pool.query(`SELECT type, source_version_id FROM org_boq_versions WHERE id = $1 AND organization_id = $2 AND project_id = $3`, [String(body.copy_from_version), orgId, projectId])).rows[0];
        if (src && src.type === "boq" && src.source_version_id) {
            const sb = (await pool.query(`SELECT id FROM org_boq_versions WHERE id = $1 AND organization_id = $2 AND project_id = $3 AND type = 'bom'`, [String(src.source_version_id), orgId, projectId])).rows[0];
            if (sb) effectiveLinkId = sb.id;
        }
    }
    if (effectiveLinkId) {
        if (type !== "boq") return { ok: false as const, status: 400, message: "link_bom_version_id is only allowed when creating a BOQ version" };
        const lb = (await pool.query(`SELECT id, project_id, type FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [effectiveLinkId, orgId])).rows[0];
        if (!lb || lb.type !== "bom" || String(lb.project_id) !== projectId) return { ok: false as const, status: 400, message: "The selected BOM version does not belong to this project." };
        linkedBomId = lb.id;
        linkedBomItemIds = new Set((await pool.query(`SELECT id FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, lb.id])).rows.map((r: any) => r.id));
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        // one version creation at a time per company, so version numbers never collide
        await client.query(`SELECT id FROM org_organizations WHERE id = $1 FOR UPDATE`, [orgId]);
        const max = await client.query(
            `SELECT COALESCE(MAX(version_number), 0) AS m FROM org_boq_versions WHERE organization_id = $1 AND project_id = $2 AND type = $3`,
            [orgId, projectId, type],
        );
        const nextVersion = Number(max.rows[0].m) + 1;
        const id = newId("ver");
        const copyFrom = body.copy_from_version ? String(body.copy_from_version) : null;
        const prev = copyFrom
            ? (await client.query(`SELECT column_config, category_order, last_template_snapshot FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [copyFrom, orgId])).rows[0]
            : undefined;
        await client.query(
            `INSERT INTO org_boq_versions (id, organization_id, project_id, project_name, project_client, project_location, version_number, status, type,
         column_config, category_order, last_template_snapshot, source_version_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12)`,
            [id, orgId, projectId, proj.name, proj.client, proj.location, nextVersion, type, asJson(prev?.column_config), asJson(prev?.category_order), asJson(prev?.last_template_snapshot), linkedBomId ?? (prev ? copyFrom : null)],
        );
        if (prev && copyFrom) {
            const items = await client.query(`SELECT id, estimator, table_data, sort_order, copied_from_item_id FROM org_boq_items WHERE organization_id = $1 AND version_id = $2 ORDER BY sort_order, created_at`, [orgId, copyFrom]);
            for (const it of items.rows) {
                await client.query(
                    `INSERT INTO org_boq_items (id, organization_id, project_id, version_id, estimator, table_data, sort_order, copied_from_item_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                    [newId("item"), orgId, projectId, id, it.estimator, asJson(it.table_data), it.sort_order, linkedBomItemIds && it.copied_from_item_id && linkedBomItemIds.has(it.copied_from_item_id) ? it.copied_from_item_id : it.id],
                );
            }
        }
        await client.query("COMMIT");
        return { ok: true as const, body: { id, project_id: projectId, version_number: nextVersion, status: "draft", type } };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

export async function updateVersion(orgId: number, versionId: string, body: Record<string, any>) {
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet." };
    if (!(await ownVersion(orgId, versionId))) return { ok: false as const, status: 404, message: "Version not found" };
    if (body.status !== undefined && !STATUSES.includes(body.status)) return { ok: false as const, status: 400, message: "Invalid status" };
    const sets: string[] = [];
    const vals: any[] = [versionId, orgId];
    const add = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
    };
    if (body.status !== undefined) add("status", body.status);
    if (body.is_locked !== undefined) add("is_locked", !!body.is_locked);
    if (body.is_disabled !== undefined) add("is_disabled", !!body.is_disabled);
    if (body.is_boq_submission !== undefined) add("is_boq_submission", !!body.is_boq_submission);
    if (body.type !== undefined && (body.type === "bom" || body.type === "boq")) add("type", body.type);
    if (body.column_config !== undefined) add("column_config", asJson(body.column_config));
    if (body.project_value !== undefined) add("project_value", String(body.project_value));
    if (sets.length > 0) {
        await pool.query(`UPDATE org_boq_versions SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 AND organization_id = $2`, vals);
    }
    return { ok: true as const };
}

export async function setCategoryOrder(orgId: number, versionId: string, order: unknown) {
    if (!(await ensureBoqTables())) return false;
    const r = await pool.query(`UPDATE org_boq_versions SET category_order = $3, updated_at = now() WHERE id = $1 AND organization_id = $2`, [versionId, orgId, asJson(order)]);
    return (r.rowCount ?? 0) > 0;
}

export async function deleteVersion(orgId: number, versionId: string) {
    if (!(await ensureBoqTables())) return false;
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(`DELETE FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, versionId]);
        const r = await client.query(`DELETE FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [versionId, orgId]);
        await client.query("COMMIT");
        return (r.rowCount ?? 0) > 0;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

export async function itemsByVersion(orgId: number, versionId: string) {
    if (!(await ensureBoqTables())) return [];
    const r = await pool.query(
        `SELECT id, project_id, version_id, estimator, table_data, copied_from_item_id, created_at
       FROM org_boq_items WHERE organization_id = $1 AND version_id = $2 ORDER BY sort_order ASC, created_at ASC`,
        [orgId, versionId],
    );
    return r.rows.map((row: any) => ({ ...row, table_data: parseTd(row.table_data) }));
}

export async function addItem(orgId: number, body: Record<string, any>) {
    const { project_id, version_id, estimator, table_data } = body;
    if (!project_id || !estimator || !table_data) return { ok: false as const, status: 400, message: "project_id, estimator, and table_data are required" };
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet." };
    const ver = version_id ? await ownVersion(orgId, String(version_id)) : undefined;
    if (!ver) return { ok: false as const, status: 404, message: "Version not found" };
    if (frozen(ver)) return { ok: false as const, status: 409, message: LOCKED_MSG, code: "VERSION_LOCKED" };
    const max = await pool.query(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, ver.id]);
    const sort = Number(max.rows[0].m) + 1;
    const id = newId("item");
    await pool.query(
        `INSERT INTO org_boq_items (id, organization_id, project_id, version_id, estimator, table_data, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, orgId, ver.project_id, ver.id, String(estimator), JSON.stringify(table_data), sort],
    );
    return { ok: true as const, body: { id, project_id: ver.project_id, version_id: ver.id, estimator, table_data, sort_order: sort } };
}

export async function addBatch(orgId: number, body: Record<string, any>) {
    const { project_id, version_id, items } = body;
    if (!project_id || !Array.isArray(items)) return { ok: false as const, status: 400, message: "project_id and items array are required" };
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet." };
    const ver = version_id ? await ownVersion(orgId, String(version_id)) : undefined;
    if (!ver) return { ok: false as const, status: 404, message: "Version not found" };
    if (frozen(ver)) return { ok: false as const, status: 409, message: LOCKED_MSG, code: "VERSION_LOCKED" };
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const max = await client.query(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, ver.id]);
        let sort = Number(max.rows[0].m) + 1;
        const existing = await client.query(`SELECT table_data FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, ver.id]);
        const seen = new Set<string>(existing.rows.map((r: any) => JSON.stringify(parseTd(r.table_data))));
        let saved = 0;
        for (const it of items) {
            if (!it?.estimator || !it?.table_data) continue;
            const key = JSON.stringify(it.table_data);
            if (seen.has(key)) continue; // same duplicate rule as the original batch import
            seen.add(key);
            await client.query(
                `INSERT INTO org_boq_items (id, organization_id, project_id, version_id, estimator, table_data, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [newId("item"), orgId, ver.project_id, ver.id, String(it.estimator), key, sort++],
            );
            saved++;
        }
        await client.query("COMMIT");
        return { ok: true as const, body: { message: "Batch items saved successfully", count: saved } };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

export async function updateItem(orgId: number, itemId: string, body: Record<string, any>) {
    if (!body.table_data) return { ok: false as const, status: 400, message: "table_data is required" };
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet." };
    const cur = (await pool.query(`SELECT table_data, version_id FROM org_boq_items WHERE id = $1 AND organization_id = $2`, [itemId, orgId])).rows[0];
    if (!cur) return { ok: false as const, status: 404, message: "BOQ item not found" };
    let td = body.table_data;
    const cf = body.changed_fields;
    if (cf && typeof cf === "object" && !Array.isArray(cf) && Object.keys(cf).length > 0) {
        td = { ...parseTd(cur.table_data), ...cf }; // same "apply only the edited fields" rule as the original
    }
    await pool.query(`UPDATE org_boq_items SET table_data = $3 WHERE id = $1 AND organization_id = $2`, [itemId, orgId, JSON.stringify(td)]);
    return { ok: true as const, body: { message: "BOM item updated successfully", table_data: td } };
}

export async function deleteItem(orgId: number, itemId: string) {
    if (!(await ensureBoqTables())) return { ok: false as const, status: 500, message: "BOM storage is not ready yet." };
    const cur = (await pool.query(`SELECT version_id FROM org_boq_items WHERE id = $1 AND organization_id = $2`, [itemId, orgId])).rows[0];
    if (!cur) return { ok: false as const, status: 404, message: "BOQ item not found" };
    const ver = await ownVersion(orgId, cur.version_id);
    if (ver && frozen(ver)) return { ok: false as const, status: 409, message: "This item belongs to a locked or approved version and cannot be deleted. Request an edit first.", code: "VERSION_LOCKED" };
    await pool.query(`DELETE FROM org_boq_items WHERE id = $1 AND organization_id = $2`, [itemId, orgId]);
    return { ok: true as const, body: { message: "BOQ item archived" } };
}

export async function reorderItems(orgId: number, itemIds: unknown) {
    if (!Array.isArray(itemIds)) return false;
    if (!(await ensureBoqTables())) return false;
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        for (let i = 0; i < itemIds.length; i++) {
            await client.query(`UPDATE org_boq_items SET sort_order = $3 WHERE id = $1 AND organization_id = $2`, [String(itemIds[i]), orgId, i]);
        }
        await client.query("COMMIT");
        return true;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

export type BomPayload = {
    versions: {
        version_number?: number;
        column_config?: unknown;
        category_order?: unknown;
        last_template_snapshot?: unknown;
        items: { estimator: string; table_data: unknown; sort_order?: number }[];
    }[];
};

const MAX_VERSIONS = 50;
const MAX_ITEMS = 20000;

/** Checks an incoming (file) payload and returns a clean copy, or an error text. */
export function cleanBomPayload(raw: any): { ok: true; bom: BomPayload } | { ok: false; message: string } {
    if (!raw || !Array.isArray(raw.versions)) return { ok: false, message: "The BOM part of the file is not valid." };
    if (raw.versions.length > MAX_VERSIONS) return { ok: false, message: "Too many BOM versions in the file." };
    let total = 0;
    const versions: BomPayload["versions"] = [];
    for (const v of raw.versions) {
        if (!v || !Array.isArray(v.items)) return { ok: false, message: "The BOM part of the file is not valid." };
        const items = [];
        for (const it of v.items) {
            if (!it || typeof it.estimator !== "string" || typeof it.table_data !== "object" || it.table_data === null) continue;
            items.push({ estimator: it.estimator.slice(0, 50), table_data: it.table_data, sort_order: Number.isFinite(Number(it.sort_order)) ? Number(it.sort_order) : undefined });
        }
        total += items.length;
        if (total > MAX_ITEMS) return { ok: false, message: "Too many BOM items in the file." };
        versions.push({ version_number: Number(v.version_number) || undefined, column_config: v.column_config, category_order: v.category_order, last_template_snapshot: v.last_template_snapshot, items });
    }
    return { ok: true, bom: { versions } };
}

/**
 * Writes BOM versions + items into the company's own tables, inside the caller's transaction.
 * Copies always start as editable drafts so the company can work on them.
 * Call ensureBoqTables() BEFORE opening the transaction.
 */
export async function importBom(
    client: any,
    orgId: number,
    projectId: string,
    project: { name: string; client: string; location: string },
    bom: BomPayload,
) {
    let nextNo = Number((await client.query(`SELECT COALESCE(MAX(version_number),0) AS m FROM org_boq_versions WHERE organization_id=$1 AND project_id=$2 AND type='bom'`, [orgId, projectId])).rows[0].m);
    let versions = 0;
    let items = 0;
    for (const v of bom.versions) {
        const verId = newId("ver");
        nextNo += 1;
        await client.query(
            `INSERT INTO org_boq_versions (id, organization_id, project_id, project_name, project_client, project_location, version_number, status, type, column_config, category_order, last_template_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'draft','bom',$8,$9,$10)`,
            [verId, orgId, projectId, project.name, project.client, project.location, nextNo, asJson(v.column_config), asJson(v.category_order), asJson(v.last_template_snapshot)],
        );
        versions++;
        let order = 0;
        for (const it of v.items) {
            await client.query(
                `INSERT INTO org_boq_items (id, organization_id, project_id, version_id, estimator, table_data, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [newId("item"), orgId, projectId, verId, it.estimator, JSON.stringify(it.table_data), it.sort_order ?? order],
            );
            order++;
            items++;
        }
    }
    return { versions, items };
}