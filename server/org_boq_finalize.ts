/**
 * Company-side BOQ / Finalize BOQ extras. Everything is saved under the company's own
 * organization_id in the company's own tables (org_boq_versions, org_boq_items from org_boq.ts,
 * plus two NEW tables created here: org_boq_history and org_boq_price_audit).
 * Original tables (boq_versions, boq_items, boq_history, materials ...) are never touched.
 *
 * Endpoints (all relative to /api, company token only):
 *   POST /boq-versions/:id/sync-from-bom      BOM -> BOQ delta sync (add / update / remove stale)
 *   POST /boq-versions/:id/make-final         mark the one final version per project + type
 *   POST /boq-versions/:id/save-edits         batch edits of material lines / sub-items
 *   GET  /boq-versions/:id/history            history log
 *   PATCH /boq-history/:id/reason             set the reason of a history entry
 *   POST /boq-versions/:id/request-edit       ask to re-open an approved version
 *   POST /boq-versions/:id/template-snapshot  save the template snapshot
 *   PUT  /boq-versions/:id/sync-project-value project value + budget/revenue snapshot
 *   POST /boq-versions/:id/log-field-change   history line for a field change
 *   GET  /boq-versions/:id/price-changes      company-material rate changes (+ /resolve, /audit)
 *   GET  /boq-items/finalized                 all finalized BOQ items of the company
 *   GET  /bom-approvals + POST /bom-approvals/:id/{approve,reject,clear,approve-edit,reject-edit}
 *        company-level approvals (any signed-in company user, because a company has no
 *        separate approver account yet)
 */
import type { Request, Response } from "express";
import { pool } from "./db/client";
import { ensureBoqTables } from "./org_boq";

export type BoqCtx = { orgId: number; userId: number | string; userName: string; method: string; path: string; req: Request; res: Response };

const newId = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
const parseTd = (v: any): any => {
    if (typeof v === "string") {
        try {
            return JSON.parse(v);
        } catch {
            return {};
        }
    }
    return v ?? {};
};
const itemName = (td: any, fallback = "Unknown Item") => td?.product_name || td?.item || td?.name || td?.category_name || fallback;

let ready: Promise<boolean> | null = null;
/** Creates the two extra tables once. Safe to call on every request. */
export function ensureFinalizeTables(): Promise<boolean> {
    if (!ready) {
        ready = ensureBoqTables()
            .then((ok) => {
                if (!ok) throw new Error("BOQ tables are not ready");
                return pool.query(
                    `CREATE TABLE IF NOT EXISTS org_boq_history (
             id TEXT PRIMARY KEY,
             organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
             version_id TEXT NOT NULL,
             user_id TEXT,
             user_full_name TEXT,
             action TEXT NOT NULL,
             item_id TEXT,
             item_name TEXT,
             field_name TEXT,
             old_value TEXT,
             new_value TEXT,
             reason TEXT,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
                );
            })
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_boq_history_ver ON org_boq_history (organization_id, version_id)`))
            .then(() =>
                pool.query(
                    `CREATE TABLE IF NOT EXISTS org_boq_price_audit (
             id TEXT PRIMARY KEY,
             organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
             boq_version_id TEXT NOT NULL,
             boq_id TEXT,
             project_id TEXT,
             material_id TEXT,
             material_name TEXT,
             previous_rate NUMERIC(15,2),
             new_rate NUMERIC(15,2),
             action TEXT NOT NULL,
             user_name TEXT,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
                ),
            )
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_boq_price_audit_ver ON org_boq_price_audit (organization_id, boq_version_id)`))
            .then(() => true)
            .catch((err) => {
                console.error("[org-boq-finalize] could not create tables:", err?.message ?? err);
                ready = null;
                return false;
            });
    }
    return ready;
}

async function log(
    orgId: number,
    c: { userId: number | string; userName: string },
    versionId: string,
    action: string,
    extra: { item_id?: string; item_name?: string; field_name?: string; old_value?: unknown; new_value?: unknown; reason?: string } = {},
) {
    try {
        const s = (v: unknown) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
        await pool.query(
            `INSERT INTO org_boq_history (id, organization_id, version_id, user_id, user_full_name, action, item_id, item_name, field_name, old_value, new_value, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [newId("hist"), orgId, versionId, String(c.userId), c.userName, action, extra.item_id ?? null, extra.item_name ?? null, extra.field_name ?? null, s(extra.old_value), s(extra.new_value), extra.reason ?? null],
        );
    } catch (e) {
        console.warn("[org-boq-finalize] history not saved:", (e as any)?.message ?? e);
    }
}

type Ver = { id: string; project_id: string; type: string; status: string; is_locked: boolean; source_version_id: string | null };
async function getVersion(orgId: number, id: string): Promise<Ver | undefined> {
    const r = await pool.query(`SELECT id, project_id, type, status, is_locked, source_version_id FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [id, orgId]);
    return r.rows[0];
}
const frozen = (v: { status: string; is_locked: boolean }) => v.is_locked || ["approved", "submitted", "pending_approval"].includes(v.status);

/** Pairs lines of the same material 1st-with-1st, 2nd-with-2nd (same idea as the original). */
function lineKeys(lines: any[]): string[] {
    const seen: Record<string, number> = {};
    return lines.map((l, i) => {
        const raw = l && typeof l === "object" ? (l.id ?? l.materialId ?? l.itemKey) : undefined;
        const base = raw != null ? String(raw) : `#${i}`;
        seen[base] = (seen[base] || 0) + 1;
        return `${base}|${seen[base]}`;
    });
}

/** BOM lines win, except fields the company edited directly in the BOQ (boq_edited marks). */
function mergeLines(bomLines: any[], boqLines: any[]): any[] {
    const boqKeys = lineKeys(boqLines);
    const byKey = new Map<string, any>();
    boqKeys.forEach((k, i) => byKey.set(k, boqLines[i]));
    const bomKeys = lineKeys(bomLines);
    return bomLines.map((src, i) => {
        const mine = byKey.get(bomKeys[i]);
        if (!mine || !src || typeof src !== "object") return src;
        const marks = mine.boq_edited && typeof mine.boq_edited === "object" ? mine.boq_edited : null;
        if (!marks) return src;
        const out = { ...src, boq_edited: marks };
        for (const f of Object.keys(marks)) if (marks[f] && mine[f] !== undefined) out[f] = mine[f];
        return out;
    });
}

const SYNCED_FIELDS = ["targetRequiredQty", "requiredUnitType", "product_name", "category", "remarks"];
const LINE_KEYS = ["materialLines", "step11_items"];
const stable = (v: any): string =>
    v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? "[" + v.map(stable).join(",") + "]" : "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
const same = (a: unknown, b: unknown) => stable(a) === stable(b); // key order never counts as a change

async function syncFromBom(c: BoqCtx, targetId: string) {
    const { orgId, res } = c;
    const bomId = String(c.req.body?.bom_version_id ?? "");
    if (!bomId) return void res.status(400).json({ message: "bom_version_id is required" });
    const [target, bom] = await Promise.all([getVersion(orgId, targetId), getVersion(orgId, bomId)]);
    if (!target) return void res.status(404).json({ message: "Target BOQ version not found" });
    if (!bom) return void res.status(404).json({ message: "Source BOM version not found" });
    if (target.project_id !== bom.project_id) return void res.status(400).json({ message: "Versions belong to different projects" });
    if (target.type !== "boq") return void res.status(400).json({ message: "Sync from BOM is only allowed into a BOQ version" });
    if (bom.type !== "bom") return void res.status(400).json({ message: "Sync source must be a BOM version" });
    if (frozen(target)) return void res.status(409).json({ message: "This BOQ version is locked. Sync from BOM is disabled for locked, submitted or approved versions.", code: "VERSION_LOCKED" });
    if (target.source_version_id && target.source_version_id !== bomId) {
        const src = await getVersion(orgId, target.source_version_id);
        if (src && src.type === "bom") {
            const n = (await pool.query(`SELECT version_number FROM org_boq_versions WHERE id = $1`, [src.id])).rows[0]?.version_number;
            return void res.status(409).json({ message: `This BOQ was created from BOM V${n} and can only sync from that version.`, code: "SOURCE_MISMATCH", source_version_id: src.id });
        }
    }

    const client = await pool.connect();
    const added: { id: string; name: string }[] = [];
    const updated: { id: string; name: string }[] = [];
    const removed: { id: string; name: string }[] = [];
    let skipped = 0;
    const hist: { action: string; id: string; name: string; field?: string; o?: unknown; n?: unknown }[] = [];
    try {
        await client.query("BEGIN");
        // one sync per BOQ version at a time, so a double click / two tabs can never add the same item twice
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`org-boq-sync:${orgId}:${targetId}`]);
        const bomItems = (await client.query(`SELECT id, estimator, table_data, sort_order FROM org_boq_items WHERE organization_id = $1 AND version_id = $2 ORDER BY sort_order, created_at`, [orgId, bomId])).rows;
        const mine = (await client.query(`SELECT id, table_data, copied_from_item_id, sort_order FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [orgId, targetId])).rows;
        const bomIds = new Set(bomItems.map((r: any) => r.id));
        const byFrom = new Map<string, any>();
        let maxSort = 0;
        for (const r of mine) {
            if (r.copied_from_item_id) byFrom.set(r.copied_from_item_id, r);
            if (Number(r.sort_order) > maxSort) maxSort = Number(r.sort_order);
        }
        // copies whose BOM source was deleted since -> remove the stale copy
        // (only copies that came from THIS bom version; rows added directly in the BOQ stay)
        for (const r of mine) {
            const src = r.copied_from_item_id;
            if (!src || bomIds.has(src)) continue;
            // the source row is gone; remove the copy only if the source does not exist anywhere (not just in this BOM)
            const other = (await client.query(`SELECT 1 FROM org_boq_items WHERE organization_id = $1 AND id = $2`, [orgId, src])).rows[0];
            if (other) continue;
            const td = parseTd(r.table_data);
            await client.query(`DELETE FROM org_boq_items WHERE id = $1 AND organization_id = $2`, [r.id, orgId]);
            removed.push({ id: r.id, name: itemName(td) });
            hist.push({ action: "AUTO_REMOVED_FROM_BOM", id: r.id, name: itemName(td) });
        }

        let next = maxSort + 1;
        for (const it of bomItems) {
            const src = parseTd(it.table_data);
            const row = byFrom.get(it.id);
            if (row) {
                skipped++;
                const cur = parseTd(row.table_data);
                const nextTd = { ...cur };
                const changes: { field: string; o: unknown; n: unknown }[] = [];
                for (const f of SYNCED_FIELDS) {
                    if (src?.[f] === undefined) continue;
                    if (!same(cur?.[f], src[f])) {
                        changes.push({ field: f, o: cur?.[f], n: src[f] });
                        nextTd[f] = src[f];
                    }
                }
                for (const k of LINE_KEYS) {
                    if (!Array.isArray(src?.[k])) continue;
                    const merged = mergeLines(src[k], Array.isArray(cur?.[k]) ? cur[k] : []);
                    if (!same(merged, cur?.[k])) {
                        changes.push({ field: k === "materialLines" ? "lines" : k, o: `${(cur?.[k] || []).length} line(s)`, n: `${merged.length} line(s)` });
                        nextTd[k] = merged;
                        delete nextTd.frontend_computed_value;
                    }
                }
                if (changes.length > 0) {
                    nextTd.bom_synced_at = new Date().toISOString();
                    await client.query(`UPDATE org_boq_items SET table_data = $3 WHERE id = $1 AND organization_id = $2`, [row.id, orgId, JSON.stringify(nextTd)]);
                    const nm = itemName(nextTd);
                    updated.push({ id: row.id, name: nm });
                    for (const ch of changes) hist.push({ action: "AUTO_SYNCED_FROM_BOM", id: row.id, name: nm, field: ch.field, o: ch.o, n: ch.n });
                }
                continue;
            }
            const id = newId("item");
            await client.query(
                `INSERT INTO org_boq_items (id, organization_id, project_id, version_id, estimator, table_data, sort_order, copied_from_item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [id, orgId, target.project_id, targetId, it.estimator, JSON.stringify({ ...src, synced_from_bom_at: new Date().toISOString() }), next++, it.id],
            );
            const nm = itemName(src, it.estimator || "Unknown Item");
            added.push({ id, name: nm });
            hist.push({ action: "SYNCED_FROM_BOM", id, name: nm });
        }
        await client.query(`UPDATE org_boq_versions SET updated_at = now() WHERE id = $1 AND organization_id = $2`, [targetId, orgId]);
        await client.query("COMMIT");
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
    for (const h of hist) await log(orgId, c, targetId, h.action, { item_id: h.id, item_name: h.name, field_name: h.field, old_value: h.o, new_value: h.n });
    res.json({
        message: `Synced ${added.length} new item(s) from BOM. ${updated.length} item(s) updated. ${removed.length} stale item(s) removed.`,
        added_count: added.length,
        updated_count: updated.length,
        skipped_count: skipped,
        removed_count: removed.length,
        added_items: added,
        updated_items: updated,
        removed_items: removed,
    });
}

async function makeFinal(c: BoqCtx, id: string) {
    const v = await getVersion(c.orgId, id);
    if (!v) return void c.res.status(404).json({ message: "Version not found" });
    const { budget, revenue } = c.req.body ?? {};
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(`UPDATE org_boq_versions SET is_last_final = FALSE WHERE organization_id = $1 AND project_id = $2 AND type = $3`, [c.orgId, v.project_id, v.type]);
        if (budget !== undefined && revenue !== undefined && Number.isFinite(Number(budget)) && Number.isFinite(Number(revenue))) {
            const b = Number(budget);
            const r = Number(revenue);
            const profit = r - b;
            const margin = r !== 0 ? (profit / r) * 100 : 0;
            await client.query(
                `UPDATE org_boq_versions SET is_last_final = TRUE, final_budget = $3, final_revenue = $4, final_profit = $5, final_margin = $6, updated_at = now() WHERE id = $1 AND organization_id = $2`,
                [id, c.orgId, b, r, profit, margin],
            );
        } else {
            await client.query(`UPDATE org_boq_versions SET is_last_final = TRUE, updated_at = now() WHERE id = $1 AND organization_id = $2`, [id, c.orgId]);
        }
        await client.query("COMMIT");
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
    await log(c.orgId, c, id, "made_final");
    c.res.json({ message: "Version set as final" });
}

/** Marks which amount fields were edited directly in a BOQ, so a later BOM sync keeps them. */
function markEdited(line: any, fields: string[]) {
    if (!line || typeof line !== "object" || fields.length === 0) return;
    const marks = line.boq_edited && typeof line.boq_edited === "object" ? { ...line.boq_edited } : {};
    for (const f of fields) marks[f] = true;
    line.boq_edited = marks;
}

async function saveEdits(c: BoqCtx, versionId: string) {
    const editedFields = c.req.body?.editedFields;
    if (!editedFields || typeof editedFields !== "object" || Object.keys(editedFields).length === 0) return void c.res.json({ message: "No edits to save" });
    const v = await getVersion(c.orgId, versionId);
    if (!v) return void c.res.status(404).json({ message: "Version not found" });
    if (frozen(v)) return void c.res.status(409).json({ message: "This version is locked or approved. Request an edit before changing items.", code: "VERSION_LOCKED" });
    const isBoq = v.type === "boq";

    const byItem: Record<string, { engine: Record<number, any>; manual: Record<number, any> }> = {};
    for (const [key, fields] of Object.entries(editedFields)) {
        const parts = key.split("-");
        if (parts.length < 3) continue;
        const idx = parseInt(parts[parts.length - 1], 10);
        if (!Number.isFinite(idx)) continue;
        const kind = parts[parts.length - 2];
        const isTyped = kind === "engine" || kind === "manual";
        const itemId = parts.slice(0, parts.length - (isTyped ? 2 : 1)).join("-");
        byItem[itemId] ??= { engine: {}, manual: {} };
        if (kind === "engine") byItem[itemId].engine[idx] = fields;
        else byItem[itemId].manual[idx] = fields;
    }

    const updatedRows: any[] = [];
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        for (const [itemId, t] of Object.entries(byItem)) {
            // only items of THIS company and THIS version can be edited
            const row = (await client.query(`SELECT id, project_id, version_id, estimator, table_data, created_at FROM org_boq_items WHERE id = $1 AND organization_id = $2 AND version_id = $3 FOR UPDATE`, [itemId, c.orgId, versionId])).rows[0];
            if (!row) continue;
            const td = parseTd(row.table_data);
            let applied = 0;
            for (const [i, f0] of Object.entries(t.engine)) {
                const line = td.materialLines?.[Number(i)];
                if (!line) continue;
                const f = f0 as any;
                const keys: string[] = [];
                if (f.supply_rate !== undefined) (line.supplyRate = Number(f.supply_rate)), keys.push("supplyRate");
                else if (f.rate !== undefined) (line.supplyRate = Number(f.rate)), keys.push("supplyRate");
                if (f.install_rate !== undefined) (line.installRate = Number(f.install_rate)), keys.push("installRate");
                if (f.qty !== undefined) (line.perUnitQty = Number(f.qty)), keys.push("perUnitQty");
                if (isBoq) markEdited(line, keys);
                if (f.rate_amendment_status !== undefined) {
                    const cur = line.rate_amendment_status;
                    const resolved = cur === "approved" || cur === "rejected";
                    const stale = f.rate_amendment_status === "pending" || f.rate_amendment_status === "draft";
                    if (!(resolved && stale)) line.rate_amendment_status = f.rate_amendment_status;
                }
                if (f.original_rate !== undefined) line.original_rate = f.original_rate;
                if (f.po_use_amended_rate !== undefined) line.po_use_amended_rate = f.po_use_amended_rate;
                if (f.indicate !== undefined) line.indicate = f.indicate;
                applied++;
            }
            for (const [i, f0] of Object.entries(t.manual)) {
                const line = td.step11_items?.[Number(i)];
                if (!line) continue;
                const incoming: any = { ...(f0 as any) };
                const cur = line.rate_amendment_status;
                if ((cur === "approved" || cur === "rejected") && (incoming.rate_amendment_status === "pending" || incoming.rate_amendment_status === "draft")) {
                    incoming.rate_amendment_status = cur;
                    delete incoming.original_rate;
                }
                td.step11_items[Number(i)] = { ...line, ...incoming };
                if (isBoq) markEdited(td.step11_items[Number(i)], Object.keys(incoming).filter((k) => ["qty", "qtyPerSqf", "supply_rate", "install_rate", "rate", "unit", "amount"].includes(k)));
                applied++;
            }
            if (applied > 0) {
                delete td.frontend_computed_value; // recomputed by the page from the new lines
                await client.query(`UPDATE org_boq_items SET table_data = $3 WHERE id = $1 AND organization_id = $2`, [itemId, c.orgId, JSON.stringify(td)]);
                updatedRows.push({ id: row.id, project_id: row.project_id, version_id: row.version_id, estimator: row.estimator, table_data: td, created_at: row.created_at });
            }
        }
        if (updatedRows.length > 0) await client.query(`UPDATE org_boq_versions SET updated_at = now() WHERE id = $1 AND organization_id = $2`, [versionId, c.orgId]);
        await client.query("COMMIT");
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
    if (updatedRows.length > 0) await log(c.orgId, c, versionId, "edited");
    c.res.json({ message: "Edits saved successfully", updatedItems: updatedRows });
}

async function priceChanges(c: BoqCtx, versionId: string) {
    const v = await getVersion(c.orgId, versionId);
    if (!v) return void c.res.json({ changes: [] });
    const items = (await pool.query(`SELECT id, table_data FROM org_boq_items WHERE organization_id = $1 AND version_id = $2`, [c.orgId, versionId])).rows;
    type Ref = { itemId: string; itemName: string; materialId: string; materialName: string; oldRate: number };
    const refs: Ref[] = [];
    for (const row of items) {
        const td = parseTd(row.table_data);
        const nm = itemName(td);
        for (const ml of Array.isArray(td.materialLines) ? td.materialLines : []) {
            const mid = ml?.id || ml?.materialId;
            const old = Number(ml?.supplyRate ?? ml?.rate);
            if (!mid || Number.isNaN(old)) continue;
            refs.push({ itemId: row.id, itemName: nm, materialId: String(mid), materialName: ml.name || "Unknown Material", oldRate: old });
        }
    }
    if (refs.length === 0) return void c.res.json({ changes: [] });
    // Only the company's OWN materials are compared. Shared (original) materials are never read here.
    const mats = await pool.query(`SELECT id::text AS id, name, rate::float AS rate FROM org_materials WHERE organization_id = $1 AND id::text = ANY($2::text[])`, [c.orgId, Array.from(new Set(refs.map((r) => r.materialId)))]);
    const cur = new Map<string, { name: string; rate: number }>(mats.rows.map((m: any) => [m.id, { name: m.name, rate: Number(m.rate) }]));
    const ign = await pool.query(
        `SELECT DISTINCT ON (boq_id, material_id) boq_id, material_id, new_rate::float AS new_rate
       FROM org_boq_price_audit WHERE organization_id = $1 AND boq_version_id = $2 AND action = 'Ignored'
      ORDER BY boq_id, material_id, created_at DESC`,
        [c.orgId, versionId],
    );
    const lastIgn = new Map<string, number>(ign.rows.map((r: any) => [`${r.boq_id}|${r.material_id}`, Number(r.new_rate)]));
    const changes = refs
        .map((r) => {
            const m = cur.get(r.materialId);
            if (!m || Number.isNaN(m.rate) || m.rate === r.oldRate) return null;
            if (lastIgn.get(`${r.itemId}|${r.materialId}`) === m.rate) return null;
            return { itemId: r.itemId, itemName: r.itemName, materialId: r.materialId, materialName: m.name || r.materialName, oldRate: r.oldRate, newRate: m.rate };
        })
        .filter(Boolean);
    c.res.json({ changes });
}

function applyRate(td: any, materialId: string, newRate: number): boolean {
    let changed = false;
    const matches = (l: any) => l && (String(l.id) === materialId || String(l.materialId) === materialId);
    const apply = (l: any) => {
        const install = Number(l.installRate ?? l.install_rate ?? 0) || 0;
        if (l.supplyRate !== undefined) l.supplyRate = newRate;
        if (l.supply_rate !== undefined) l.supply_rate = newRate;
        if (l.rateSqft !== undefined) l.rateSqft = newRate;
        l.rate = newRate + install;
        const q = l.requiredQty ?? l.qty ?? l.perUnitQty ?? l.baseQty;
        if (q !== undefined) l.amount = (l.rate || 0) * (Number(q) || 0);
        changed = true;
        return l;
    };
    for (const k of LINE_KEYS) if (Array.isArray(td?.[k])) td[k] = td[k].map((l: any) => (matches(l) ? apply(l) : l));
    return changed;
}

async function resolvePrice(c: BoqCtx, versionId: string) {
    const action = c.req.body?.action === "ignore" ? "ignore" : "update";
    const changes: { itemId: string; materialId: string }[] = Array.isArray(c.req.body?.changes) ? c.req.body.changes : [];
    if (changes.length === 0) return void c.res.status(400).json({ message: "changes[] is required" });
    const v = await getVersion(c.orgId, versionId);
    if (!v) return void c.res.status(404).json({ message: "Version not found" });
    if (action === "update" && frozen(v)) return void c.res.status(409).json({ message: "This version is locked or approved. Request an edit first.", code: "VERSION_LOCKED" });
    const results: any[] = [];
    for (const ch of changes) {
        const itemId = String(ch?.itemId ?? "");
        const materialId = String(ch?.materialId ?? "");
        if (!itemId || !materialId) continue;
        const row = (await pool.query(`SELECT id, table_data, copied_from_item_id FROM org_boq_items WHERE id = $1 AND organization_id = $2 AND version_id = $3`, [itemId, c.orgId, versionId])).rows[0];
        if (!row) {
            results.push({ itemId, materialId, error: "BOQ item not found" });
            continue;
        }
        const td = parseTd(row.table_data);
        const line = [...(td.materialLines || []), ...(td.step11_items || [])].find((l: any) => l && (String(l.id) === materialId || String(l.materialId) === materialId));
        const oldRate = Number(line?.supplyRate ?? line?.supply_rate ?? line?.rate ?? 0);
        const mat = (await pool.query(`SELECT name, rate::float AS rate FROM org_materials WHERE organization_id = $1 AND id::text = $2`, [c.orgId, materialId])).rows[0];
        const newRate = mat ? Number(mat.rate) : oldRate;
        let boq = "Not Updated";
        let bom = "Not Updated";
        if (action === "update" && mat) {
            delete td.frontend_computed_value;
            if (applyRate(td, materialId, newRate)) {
                await pool.query(`UPDATE org_boq_items SET table_data = $3 WHERE id = $1 AND organization_id = $2`, [itemId, c.orgId, JSON.stringify(td)]);
                boq = "Updated";
            }
            if (row.copied_from_item_id) {
                const src = (await pool.query(`SELECT i.id, i.table_data FROM org_boq_items i JOIN org_boq_versions bv ON bv.id = i.version_id AND bv.organization_id = i.organization_id
                                        WHERE i.id = $1 AND i.organization_id = $2 AND bv.is_locked = FALSE AND bv.status NOT IN ('approved','submitted','pending_approval')`, [row.copied_from_item_id, c.orgId])).rows[0];
                if (src) {
                    const std = parseTd(src.table_data);
                    delete std.frontend_computed_value;
                    if (applyRate(std, materialId, newRate)) {
                        await pool.query(`UPDATE org_boq_items SET table_data = $3 WHERE id = $1 AND organization_id = $2`, [src.id, c.orgId, JSON.stringify(std)]);
                        bom = "Updated";
                    }
                }
            }
        }
        await pool.query(
            `INSERT INTO org_boq_price_audit (id, organization_id, boq_version_id, boq_id, project_id, material_id, material_name, previous_rate, new_rate, action, user_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [newId("aud"), c.orgId, versionId, itemId, v.project_id, materialId, mat?.name || line?.name || "Unknown Material", oldRate, newRate, action === "update" ? "Updated" : "Ignored", c.userName],
        );
        results.push({ itemId, materialId, boq_status: boq, bom_status: bom });
    }
    c.res.json({ results });
}

export async function handleOrgBoqExtras(c: BoqCtx): Promise<boolean> {
    const { method: m, path: p, res } = c;
    const ver = p.match(/^\/boq-versions\/([^/]+)\/([a-z-]+(?:\/[a-z]+)?)$/);
    const appr = p.match(/^\/bom-approvals\/([^/]+)\/([a-z-]+)$/);
    const histReason = p.match(/^\/boq-history\/([^/]+)\/reason$/);
    const isOurs =
        (ver && ["sync-from-bom", "make-final", "save-edits", "history", "request-edit", "template-snapshot", "sync-project-value", "log-field-change", "price-changes", "price-changes/resolve", "price-changes/audit"].includes(ver[2])) ||
        !!appr ||
        !!histReason ||
        (m === "GET" && (p === "/bom-approvals" || p === "/boq-items/finalized"));
    if (!isOurs) return false;

    if (!(await ensureFinalizeTables())) {
        res.status(500).json({ message: "BOQ storage is not ready yet. Please try again." });
        return true;
    }
    const id = ver ? decodeURIComponent(ver[1]) : "";
    const body = c.req.body ?? {};

    if (ver) {
        const sub = ver[2];
        if (m === "POST" && sub === "sync-from-bom") await syncFromBom(c, id);
        else if (m === "POST" && sub === "make-final") await makeFinal(c, id);
        else if (m === "POST" && sub === "save-edits") await saveEdits(c, id);
        else if (m === "GET" && sub === "price-changes") await priceChanges(c, id);
        else if (m === "POST" && sub === "price-changes/resolve") await resolvePrice(c, id);
        else if (m === "GET" && sub === "price-changes/audit") {
            const r = await pool.query(`SELECT * FROM org_boq_price_audit WHERE organization_id = $1 AND boq_version_id = $2 ORDER BY created_at DESC`, [c.orgId, id]);
            res.json({ audit: r.rows });
        } else if (m === "GET" && sub === "history") {
            const r = await pool.query(`SELECT * FROM org_boq_history WHERE organization_id = $1 AND version_id = $2 ORDER BY created_at DESC`, [c.orgId, id]);
            res.json({ history: r.rows.map((h: any) => ({ ...h, item_name: h.item_name || "Unknown Item" })) });
        } else if (m === "POST" && sub === "request-edit") {
            const r = await pool.query(`UPDATE org_boq_versions SET status = 'edit_requested', is_locked = TRUE, updated_at = now() WHERE id = $1 AND organization_id = $2 AND status = 'approved' RETURNING id`, [id, c.orgId]);
            if (!r.rowCount) res.status(400).json({ message: "Can only request edit for approved versions" });
            else {
                await log(c.orgId, c, id, "edit_requested", { reason: typeof body.reason === "string" ? body.reason : undefined });
                res.json({ message: "Edit request submitted successfully" });
            }
        } else if (m === "POST" && sub === "template-snapshot") {
            const r = await pool.query(`UPDATE org_boq_versions SET last_template_snapshot = $3 WHERE id = $1 AND organization_id = $2`, [id, c.orgId, JSON.stringify(body.snapshot ?? null)]);
            if (!r.rowCount) res.status(404).json({ message: "Version not found" });
            else res.json({ message: "Snapshot saved" });
        } else if (m === "PUT" && sub === "sync-project-value") {
            const sets: string[] = [];
            const vals: any[] = [id, c.orgId];
            const add = (col: string, v: unknown) => (vals.push(v), sets.push(`${col} = $${vals.length}`));
            if (body.project_value !== undefined && body.project_value !== null) add("project_value", String(body.project_value));
            const { budget, revenue } = body;
            if (budget !== undefined && revenue !== undefined && Number.isFinite(Number(budget)) && Number.isFinite(Number(revenue))) {
                const profit = body.profit !== undefined ? Number(body.profit) : Number(revenue) - Number(budget);
                const margin = body.margin !== undefined ? Number(body.margin) : Number(revenue) !== 0 ? (profit / Number(revenue)) * 100 : 0;
                add("final_budget", Number(budget));
                add("final_revenue", Number(revenue));
                add("final_profit", profit);
                add("final_margin", margin);
            }
            if (sets.length) await pool.query(`UPDATE org_boq_versions SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 AND organization_id = $2`, vals);
            res.json({ success: true });
        } else if (m === "POST" && sub === "log-field-change") {
            if (await getVersion(c.orgId, id)) {
                await log(c.orgId, c, id, String(body.action || "field_changed").slice(0, 60), {
                    item_id: body.item_id ?? body.itemId,
                    item_name: body.item_name ?? body.itemName,
                    field_name: body.field_name ?? body.field,
                    old_value: body.old_value ?? body.oldValue,
                    new_value: body.new_value ?? body.newValue,
                    reason: typeof body.reason === "string" ? body.reason : undefined,
                });
            }
            res.json({ success: true });
        } else return false;
        return true;
    }

    if (histReason) {
        if (c.method !== "PATCH" || typeof body.reason !== "string") {
            res.status(400).json({ message: "reason must be a string" });
            return true;
        }
        const r = await pool.query(`UPDATE org_boq_history SET reason = $3 WHERE id = $1 AND organization_id = $2 RETURNING id, reason`, [decodeURIComponent(histReason[1]), c.orgId, body.reason.trim()]);
        if (!r.rows[0]) res.status(404).json({ message: "History entry not found" });
        else res.json({ success: true, history: r.rows[0] });
        return true;
    }

    if (m === "GET" && p === "/boq-items/finalized") {
        const r = await pool.query(
            `SELECT id, project_id, version_id, estimator, table_data, created_at FROM org_boq_items
        WHERE organization_id = $1 AND (table_data::jsonb)->>'is_finalized' = 'true' ORDER BY sort_order ASC, created_at DESC`,
            [c.orgId],
        );
        res.json({ items: r.rows.map((x: any) => ({ ...x, table_data: parseTd(x.table_data) })) });
        return true;
    }

    if (m === "GET" && p === "/bom-approvals") {
        const r = await pool.query(
            `SELECT * FROM org_boq_versions WHERE organization_id = $1 AND status != 'draft'
          AND (is_cleared IS NOT TRUE OR status IN ('edit_requested','pending_approval','submitted'))
        ORDER BY created_at DESC`,
            [c.orgId],
        );
        res.json({ approvals: r.rows });
        return true;
    }

    if (appr && m === "POST") {
        const vid = decodeURIComponent(appr[1]);
        const act = appr[2];
        const v = await getVersion(c.orgId, vid);
        if (!v) {
            res.status(404).json({ message: "Version not found" });
            return true;
        }
        const w = `WHERE id = $1 AND organization_id = $2`;
        if (act === "approve") {
            const lock = body.is_locked !== undefined ? !!body.is_locked : null;
            await pool.query(
                `UPDATE org_boq_versions SET status = 'approved', is_locked = ${lock === null ? "CASE WHEN is_boq_submission IS TRUE THEN TRUE ELSE FALSE END" : "$3"}, updated_at = now() ${w}`,
                lock === null ? [vid, c.orgId] : [vid, c.orgId, lock],
            );
            await log(c.orgId, c, vid, "approved");
            res.json({ message: "BOM version approved successfully" });
        } else if (act === "reject") {
            await pool.query(`UPDATE org_boq_versions SET status = 'rejected', rejection_reason = $3, updated_at = now() ${w}`, [vid, c.orgId, body.reason ?? null]);
            await log(c.orgId, c, vid, "rejected", { reason: body.reason });
            res.json({ message: "BOM version rejected successfully" });
        } else if (act === "clear") {
            await pool.query(`UPDATE org_boq_versions SET is_cleared = TRUE ${w}`, [vid, c.orgId]);
            res.json({ message: "BOM version cleared successfully" });
        } else if (act === "approve-edit") {
            const r = await pool.query(`UPDATE org_boq_versions SET status = 'draft', is_locked = FALSE, updated_at = now() ${w} AND status = 'edit_requested' RETURNING id`, [vid, c.orgId]);
            if (!r.rowCount) res.status(400).json({ message: "Invalid request or version status" });
            else {
                await log(c.orgId, c, vid, "edit_approved");
                res.json({ message: "Edit request approved successfully. Version is now draft." });
            }
        } else if (act === "reject-edit") {
            const r = await pool.query(`UPDATE org_boq_versions SET status = 'approved', rejection_reason = $3, updated_at = now() ${w} AND status = 'edit_requested' RETURNING id`, [vid, c.orgId, body.reason ?? null]);
            if (!r.rowCount) res.status(400).json({ message: "Invalid request or version status" });
            else {
                await log(c.orgId, c, vid, "edit_rejected", { reason: body.reason });
                res.json({ message: "Edit request rejected successfully." });
            }
        } else res.status(404).json({ message: "Not found" });
        return true;
    }
    return false;
}