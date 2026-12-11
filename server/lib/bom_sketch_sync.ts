import { query } from "../db/client";
import { convertSketchToBoqItems } from "./sketch_converter";
import { archiveService } from "../archive_service";

const FEATURE_FLAG = process.env.FEATURE_BOM_SKETCH_SYNC_ENABLED !== 'false';

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

const parseTd = (raw: any): any => {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return raw || {};
};
const num = (v: any): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
};
const sameNum = (a: any, b: any) => {
  const x = num(a), y = num(b);
  return x !== null && y !== null && Math.abs(x - y) < 1e-9;
};
const sameVal = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
const newId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

// BOM item value calculator. routes.ts owns computeItemValue, so it registers it here
// instead of this file keeping a second copy of the calculation.
let computeValueFn: ((td: any) => number) | null = null;
export function registerValueComputer(fn: (td: any) => number) { computeValueFn = fn; }
const valueOf = (td: any, fallback: number) => {
  try { return computeValueFn ? computeValueFn(td) : fallback; } catch { return fallback; }
};

// Serialises sync work per sketch plan. Both directions (sketch save -> BOM, BOM save -> sketch)
// and the link step take the same lock, so two overlapping saves can no longer both decide
// "this item has no counterpart yet" and each create one (duplicates), and a delete-cleanup can
// no longer run against a half-finished insert.
const locks = new Map<string, Promise<void>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(r => { release = r; });
  const chained = prev.then(() => mine);
  locks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}
export const withSketchPlanLock = withLock;

const isVersionEditable = async (versionId: string) => {
  try {
    const res = await query("SELECT status, is_locked FROM boq_versions WHERE id = $1 LIMIT 1", [versionId]);
    if (res.rows.length === 0) return false;
    const v = res.rows[0];
    if (v.is_locked) return false;
    if (v.status && ['approved', 'submitted', 'final', 'pending_approval', 'edit_requested'].includes(String(v.status))) return false;
    return true;
  } catch (err) {
    console.error("[bom_sketch_sync] isVersionEditable error", err);
    return false;
  }
};

const getHiddenBoqItemIds = async (): Promise<Set<string>> => {
  const archived = await archiveService.getArchivedItemIds('boq_items');
  const trashed = await archiveService.getTrashedItemIds('boq_items');
  return new Set<string>([...archived, ...trashed]);
};

// ─────────────────────────────────────────────────────────────────────────────
// Quantity model
//
// A sketch row's qty maps to:
//   - engine-based BOM item (materialLines + targetRequiredQty): targetRequiredQty
//   - plain BOM item (single line in step11_items, what a plain sketch material becomes):
//     that line's qty (+ finalize_qty, which is set alongside it at generation time)
// Plain items with several lines (a loose multi-line group) have no single qty, so qty is
// not synced for them.
// ─────────────────────────────────────────────────────────────────────────────

const isEngineTd = (td: any) => !!(td && td.materialLines && td.targetRequiredQty !== undefined);
const linesOf = (td: any): any[] => (Array.isArray(td?.step11_items) ? td.step11_items : []);

export const bomQtyOf = (td: any): number | null => {
  if (!td) return null;
  if (isEngineTd(td)) return num(td.targetRequiredQty);
  const lines = linesOf(td);
  if (lines.length === 1) {
    const q = num(lines[0]?.qty ?? lines[0]?.qtyPerSqf);
    if (q !== null) return q;
  }
  if (lines.length === 0) return num(td.finalize_qty ?? td.qty);
  return null;
};

// Same value, read off the object convertSketchToBoqItems builds from a sketch row.
const convertedQtyOf = (t: any): number | null => {
  if (!t) return null;
  if (t.targetRequiredQty !== undefined) return num(t.targetRequiredQty);
  if (t.finalize_qty !== undefined) return num(t.finalize_qty);
  return num(linesOf(t)[0]?.qty);
};

// Writes a sketch-side qty onto a BOM item's table_data. Returns true if it changed anything.
function applySketchQtyToBom(td: any, q: number, prevSnapshotQty: any): boolean {
  if (isEngineTd(td)) {
    if (sameNum(td.targetRequiredQty, q)) return false;
    td.targetRequiredQty = q;
    return true;
  }
  const lines = linesOf(td);
  if (lines.length !== 1) return false;
  const oldQty = lines[0]?.qty ?? lines[0]?.qtyPerSqf;
  const line = { ...lines[0], qty: q };
  if (line.qtyPerSqf !== undefined) line.qtyPerSqf = q;
  if (line.amount !== undefined) {
    const rate = num(line.rate ?? line.supply_rate) || 0;
    line.amount = Number((q * rate).toFixed(2));
  }
  td.step11_items = [line];
  // finalize_qty is what BOM totals use. Only move it when it was simply tracking the line
  // (or was never set); a value somebody set on purpose stays.
  const fq = td.finalize_qty;
  if (fq === undefined || fq === null || fq === "" || sameNum(fq, oldQty) || sameNum(fq, prevSnapshotQty)) {
    td.finalize_qty = q;
  }
  return !sameNum(oldQty, q);
}

// The sketch-owned values of a converted sketch item. Stored on the BOQ item as
// `sketch_sync_snapshot`: the last values both sides agreed on. A field is only copied across
// when it differs from this snapshot, i.e. when that side really changed it since the last
// sync. This is what stops an unrelated save from reverting the other side's newer edits.
const sketchSnapshotOf = (t: any) => {
  const snap: any = {
    product_name: t.product_name,
    requiredUnitType: t.requiredUnitType,
    category: t.category || t.category_name || "",
    remarks: t.remarks,
    finalize_description: t.finalize_description,
  };
  const q = convertedQtyOf(t);
  if (q !== null) snap.qty = q;
  return snap;
};
export const buildSketchSnapshot = sketchSnapshotOf;

// ─────────────────────────────────────────────────────────────────────────────
// Identifier resolution: which BOM item in a version belongs to which sketch item
// ─────────────────────────────────────────────────────────────────────────────

// sketch_item_id -> boq_item_id for one BOM version. The mapping table is primary; the
// sketch_item_id stored in an item's table_data is the fallback (a cloned version carries it
// but has no mapping rows). `mapped` lists which entries came from the mapping table.
export async function buildSketchIndexForVersion(versionId: string): Promise<{ index: Map<string, string>; mapped: Set<string> }> {
  const hidden = await getHiddenBoqItemIds();
  const index = new Map<string, string>();
  const mapped = new Set<string>();
  const m = await query(
    `SELECT m.sketch_item_id, m.boq_item_id
     FROM bom_item_sketch_item_map m JOIN boq_items b ON b.id = m.boq_item_id
     WHERE b.version_id = $1`,
    [versionId]
  );
  for (const r of m.rows) {
    if (hidden.has(r.boq_item_id)) continue;
    index.set(r.sketch_item_id, r.boq_item_id);
    mapped.add(r.sketch_item_id);
  }
  const items = await query(`SELECT id, table_data FROM boq_items WHERE version_id = $1`, [versionId]);
  for (const r of items.rows) {
    if (hidden.has(r.id)) continue;
    const sid = parseTd(r.table_data).sketch_item_id;
    if (sid && !index.has(sid)) index.set(sid, r.id);
  }
  return { index, mapped };
}

const upsertMapping = async (boqItemId: string, sketchItemId: string) => {
  try {
    await query(
      `INSERT INTO bom_item_sketch_item_map (id, boq_item_id, sketch_item_id, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (sketch_item_id) DO UPDATE SET boq_item_id = EXCLUDED.boq_item_id, created_at = NOW()`,
      [newId('bm'), boqItemId, sketchItemId]
    );
    return true;
  } catch (e) {
    console.error(`[bom_sketch_sync] mapping error ${boqItemId} -> ${sketchItemId}`, e);
    return false;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Linking
// ─────────────────────────────────────────────────────────────────────────────

export async function linkVersionToSketchPlan(versionId: string, sketchPlanId: string, userId?: string) {
  if (!FEATURE_FLAG) {
    console.log("[bom_sketch_sync] Feature disabled; skipping link");
    return;
  }
  try {
    await withLock(`p:${sketchPlanId}`, async () => {
      // Enforce 1-to-1 active relationship from BOTH sides:
      // 1. Deactivate any previous BOM links for this Sketch Plan
      await query(`UPDATE bom_sketch_links SET is_active = FALSE WHERE sketch_plan_id = $1`, [sketchPlanId]);
      // 2. Deactivate any previous Sketch Plan links for this BOM Version
      await query(`UPDATE bom_sketch_links SET is_active = FALSE WHERE bom_version_id = $1`, [versionId]);

      await query(
        `INSERT INTO bom_sketch_links (id, bom_version_id, sketch_plan_id, linked_at, is_active, created_by)
         VALUES ($1, $2, $3, NOW(), TRUE, $4)
         ON CONFLICT (bom_version_id, sketch_plan_id) DO UPDATE SET is_active = TRUE, linked_at = NOW(), created_by = $4`,
        [newId('bsl'), versionId, sketchPlanId, userId || null]
      );

      // Map BOQ items that carry a sketch_item_id. Only sketch items that really belong to THIS
      // plan are mapped (an id inherited from another plan must not be pointed at this link),
      // and archived items are skipped.
      const planItems = await query(`SELECT id FROM sketch_plan_items WHERE plan_id = $1`, [sketchPlanId]);
      const planItemIds = new Set<string>(planItems.rows.map((r: any) => r.id));
      const hidden = await getHiddenBoqItemIds();
      const itemsRes = await query(`SELECT id, table_data FROM boq_items WHERE version_id = $1`, [versionId]);

      let convertedBySketchId: Map<string, any> | null = null;
      for (const row of itemsRes.rows) {
        if (hidden.has(row.id)) continue;
        const td = parseTd(row.table_data);
        const sketchItemId = td?.sketch_item_id;
        if (!sketchItemId || !planItemIds.has(sketchItemId)) continue;
        await upsertMapping(row.id, sketchItemId);

        // Items generated before snapshots existed have no baseline, so the first sketch edit
        // after linking would only be "seeded" and lost. Give them one now.
        if (!td.sketch_sync_snapshot) {
          try {
            if (!convertedBySketchId) {
              convertedBySketchId = new Map();
              for (const t of await convertSketchToBoqItems(sketchPlanId)) if (t.sketch_item_id) convertedBySketchId.set(t.sketch_item_id, t);
            }
            const t = convertedBySketchId.get(sketchItemId);
            if (t) {
              await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify({ ...td, sketch_sync_snapshot: sketchSnapshotOf(t) }), row.id]);
            }
          } catch (e) {
            console.error("[bom_sketch_sync] snapshot seed error", e);
          }
        }
      }
      console.log(`[bom_sketch_sync] Linked version ${versionId} to sketch ${sketchPlanId}`);
    });
  } catch (err) {
    console.error("[bom_sketch_sync] linkVersionToSketchPlan error", err);
  }
}

// A BOM version created as a copy of a linked BOM version keeps the sketch link: the plan's
// active link moves to the new version (still 1-to-1) and the item mappings follow the copied
// items. Does nothing if the source version has no active link.
export async function carryLinkToClonedVersion(newVersionId: string, sourceVersionId: string, userId?: string) {
  if (!FEATURE_FLAG) return;
  try {
    const r = await query(
      `SELECT sketch_plan_id FROM bom_sketch_links WHERE bom_version_id = $1 AND is_active = TRUE ORDER BY linked_at DESC LIMIT 1`,
      [sourceVersionId]
    );
    if (r.rows.length === 0) return;
    await linkVersionToSketchPlan(newVersionId, r.rows[0].sketch_plan_id, userId);
  } catch (err) {
    console.error("[bom_sketch_sync] carryLinkToClonedVersion error", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sketch -> BOM
// ─────────────────────────────────────────────────────────────────────────────

export async function syncSketchPlanToBoq(sketchPlanId: string) {
  if (!FEATURE_FLAG) {
    console.log("[bom_sketch_sync] Feature flag disabled, skipping syncSketchPlanToBoq");
    return;
  }
  try {
    await withLock(`p:${sketchPlanId}`, async () => {
      const linkRes = await query("SELECT * FROM bom_sketch_links WHERE sketch_plan_id = $1 AND is_active = TRUE ORDER BY linked_at DESC LIMIT 1", [sketchPlanId]);
      if (linkRes.rows.length === 0) {
        console.log(`[bom_sketch_sync] No active link found for sketch ${sketchPlanId}; skipping`);
        return;
      }
      const versionId = linkRes.rows[0].bom_version_id;
      if (!(await isVersionEditable(versionId))) {
        console.log(`[bom_sketch_sync] Target version ${versionId} not editable; skipping sync`);
        return;
      }
      const verRes = await query("SELECT project_id FROM boq_versions WHERE id = $1 LIMIT 1", [versionId]);
      if (verRes.rows.length === 0) {
        console.log(`[bom_sketch_sync] BOM version ${versionId} not found in boq_versions; skipping`);
        return;
      }
      const projectId = verRes.rows[0].project_id;

      const boqDatas = await convertSketchToBoqItems(sketchPlanId);
      const { index, mapped } = await buildSketchIndexForVersion(versionId);

      let synced = 0, inserted = 0, deleted = 0;
      for (const tData of boqDatas) {
        const sketchItemId = tData.sketch_item_id;
        if (!sketchItemId) continue;
        const boqItemId = index.get(sketchItemId);

        if (boqItemId) {
          if (!mapped.has(sketchItemId)) await upsertMapping(boqItemId, sketchItemId); // repair a missing mapping
          const existingRes = await query(`SELECT table_data, computed_value FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
          if (existingRes.rows.length === 0) continue;
          const existing = parseTd(existingRes.rows[0].table_data);
          const compVal = existingRes.rows[0].computed_value || 0;

          // Take a field from the sketch only when the SKETCH changed it since the last sync.
          // Items with no snapshot yet are only seeded, not overwritten.
          const sketchNow: Record<string, any> = sketchSnapshotOf(tData);
          const lastSeen = existing && typeof existing.sketch_sync_snapshot === 'object' ? existing.sketch_sync_snapshot : null;
          const newTd = { ...existing };
          let qtyApplied = false;
          let touched = false;
          if (lastSeen) {
            for (const f of Object.keys(sketchNow)) {
              const v = sketchNow[f];
              if (v === undefined) continue;
              if (f === 'qty') {
                // A snapshot from before qty was tracked has no qty to compare with: seed only.
                if (lastSeen.qty === undefined || sameNum(lastSeen.qty, v)) continue;
                if (applySketchQtyToBom(newTd, Number(v), lastSeen.qty)) { qtyApplied = true; touched = true; }
                continue;
              }
              if ((f === 'category' || f === 'finalize_description') && !v) continue;
              if (!sameVal(lastSeen[f], v)) { newTd[f] = v; touched = true; }
            }
            if (sketchNow.category && !sameVal(lastSeen.category, sketchNow.category)) newTd.category_name = sketchNow.category;
          }
          const snapChanged = !sameVal(existing.sketch_sync_snapshot, { ...(lastSeen || {}), ...sketchNow });
          newTd.sketch_sync_snapshot = { ...(lastSeen || {}), ...sketchNow };

          // Nothing changed on either the BOM item or the snapshot: leave the row alone.
          if (!touched && !snapChanged) continue;
          await query(
            `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
            [JSON.stringify(newTd), qtyApplied ? valueOf(newTd, compVal) : compVal, boqItemId]
          );
          synced++;
        } else {
          // New sketch item -> new BOQ item (index already covers mapped AND unmapped-but-tagged items, so no duplicate)
          const newItemId = newId('item');
          const seeded = { ...tData, sketch_sync_snapshot: sketchSnapshotOf(tData) };
          await query(
            `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, user_added, sort_order, computed_value, created_at)
             VALUES ($1, $2, $3, $4, $5, true, $6, $7, NOW())`,
            [newItemId, projectId, (tData.product_name || 'Sketch Item').substring(0, 50), JSON.stringify(seeded), versionId, 99999, valueOf(seeded, 0)]
          );
          const ok = await upsertMapping(newItemId, sketchItemId);
          if (!ok) {
            // Never leave an unmapped copy behind; the next sync would insert it again.
            await query(`DELETE FROM boq_items WHERE id = $1`, [newItemId]).catch(() => { });
            continue;
          }
          index.set(sketchItemId, newItemId);
          inserted++;
        }
      }

      // Cleanup: BOQ items mapped to sketch items that are no longer in this plan.
      const currentSketchItemIds = new Set<string>(boqDatas.map((t: any) => t.sketch_item_id).filter(Boolean));
      for (const sketchItemId of Array.from(mapped)) {
        if (currentSketchItemIds.has(sketchItemId)) continue;
        const boqItemId = index.get(sketchItemId);
        if (!boqItemId) continue;
        // Re-check against the database: a sketch item created after the list above was read
        // (for example one a BOM edit just added) must not be treated as deleted.
        const stillThere = await query(`SELECT 1 FROM sketch_plan_items WHERE id = $1 AND plan_id = $2 LIMIT 1`, [sketchItemId, sketchPlanId]);
        if (stillThere.rows.length > 0) continue;
        const row = await query(`SELECT * FROM boq_items WHERE id = $1`, [boqItemId]);
        if (row.rows.length === 0) continue;
        console.log(`[bom_sketch_sync] Removing BOQ item ${boqItemId}: its sketch item ${sketchItemId} is no longer in the plan`);
        // Archive (what a BOM-side delete does) instead of destroying the row, so it stays recoverable.
        await archiveService.archiveItem('boq_items', boqItemId, row.rows[0]);
        await query(`DELETE FROM bom_item_sketch_item_map WHERE boq_item_id = $1`, [boqItemId]);
        deleted++;
      }

      console.log(`[bom_sketch_sync] Synced sketch ${sketchPlanId} -> BOQ version ${versionId} (updated: ${synced}, inserted: ${inserted}, deleted: ${deleted})`);
    });
  } catch (err) {
    console.error("[bom_sketch_sync] syncSketchPlanToBoq error", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// BOM -> Sketch
// ─────────────────────────────────────────────────────────────────────────────

export async function syncBoqItemToSketch(boqItemId: string, _tableDataFromCaller?: any) {
  if (!FEATURE_FLAG) return;
  try {
    const itemRes = await query(`SELECT version_id FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
    if (itemRes.rows.length === 0) return;
    const versionId = itemRes.rows[0].version_id;
    if (!versionId) return;
    const linkRes = await query(`SELECT sketch_plan_id FROM bom_sketch_links WHERE bom_version_id = $1 AND is_active = TRUE ORDER BY linked_at DESC LIMIT 1`, [versionId]);
    if (linkRes.rows.length === 0) return;
    const sketchPlanId = linkRes.rows[0].sketch_plan_id;

    await withLock(`p:${sketchPlanId}`, async () => {
      if (!(await isVersionEditable(versionId))) return;

      // Always work from the row as it is in the database now. The copy a caller holds can be
      // older than what another save or a sketch sync has written since.
      const fresh = await query(`SELECT table_data FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
      if (fresh.rows.length === 0) return;
      if ((await getHiddenBoqItemIds()).has(boqItemId)) return;
      const td = parseTd(fresh.rows[0].table_data);

      let sketchItemId = td.sketch_item_id;
      if (!sketchItemId) {
        const mapRes = await query(`SELECT sketch_item_id FROM bom_item_sketch_item_map WHERE boq_item_id = $1 LIMIT 1`, [boqItemId]);
        if (mapRes.rows.length > 0) sketchItemId = mapRes.rows[0].sketch_item_id;
      }

      const bomNow: Record<string, any> = {
        product_name: td.product_name,
        requiredUnitType: td.requiredUnitType,
        category: td.category,
        remarks: td.remarks,
        finalize_description: td.finalize_description,
        qty: bomQtyOf(td),
      };

      // ── No sketch counterpart yet: create it (this is "material added in BOM") ──
      if (!sketchItemId) {
        const newSketchItemId = `ski-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
        try {
          const maxSortRes = await query(`SELECT COALESCE(MAX(sort_order), 0) as max_sort FROM sketch_plan_items WHERE plan_id = $1`, [sketchPlanId]);
          const nextSort = (maxSortRes.rows[0]?.max_sort || 0) + 1;
          const itemName = td.product_name || td.item_name || td.name || null;
          const qty = bomNow.qty !== null && bomNow.qty !== undefined ? bomNow.qty : (td.qty || 1);
          const unit = td.requiredUnitType || td.unit || null;
          const category = td.category || td.category_name || null;
          const remarks = td.remarks || null;

          await query(
            `INSERT INTO sketch_plan_items (id, plan_id, item_name, description, length, width, height, qty, unit, remarks, material_id, dimension_unit, assigned_vendor_id, vendor_name, dimensions, assigned_user_id, assigned_user_name, user_task_status, category, sort_order, item_description, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'unassigned', $11, $12, NULL, NOW())`,
            [newSketchItemId, sketchPlanId, itemName, td.finalize_description || td.description || null, null, null, null, qty, unit, remarks, category, nextSort]
          );
          const mapped = await upsertMapping(boqItemId, newSketchItemId);
          if (!mapped) {
            // No mapping means the next sync would create another copy: undo this one.
            await query(`DELETE FROM sketch_plan_items WHERE id = $1`, [newSketchItemId]).catch(() => { });
            return;
          }
          // Write the id onto the row as it is now (not a stale copy) and record the baseline.
          const again = await query(`SELECT table_data FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
          const cur = again.rows.length ? parseTd(again.rows[0].table_data) : td;
          const baseline: any = {};
          for (const k of Object.keys(bomNow)) if (bomNow[k] !== undefined && bomNow[k] !== null) baseline[k] = bomNow[k];
          if (baseline.category === undefined) baseline.category = category || "";
          await query(
            `UPDATE boq_items SET table_data = $1, created_at = NOW() WHERE id = $2`,
            [JSON.stringify({ ...cur, sketch_item_id: newSketchItemId, sketch_sync_snapshot: baseline }), boqItemId]
          );
          console.log(`[bom_sketch_sync] Created sketch item ${newSketchItemId} for BOQ item ${boqItemId} in plan ${sketchPlanId}`);
        } catch (err) {
          console.error("[bom_sketch_sync] Failed to create sketch item for BOQ item", err);
        }
        return;
      }

      // ── Has a sketch counterpart: push only what the BOM changed since the last sync ──
      // The id must belong to the plan this version is linked to; an id inherited from another
      // plan (e.g. through a version copy) must never be written to.
      const sk = await query(`SELECT id FROM sketch_plan_items WHERE id = $1 AND plan_id = $2 LIMIT 1`, [sketchItemId, sketchPlanId]);
      if (sk.rows.length === 0) {
        console.log(`[bom_sketch_sync] Sketch item ${sketchItemId} is not in linked plan ${sketchPlanId}; not syncing BOQ item ${boqItemId}`);
        return;
      }

      const lastSeen = td.sketch_sync_snapshot && typeof td.sketch_sync_snapshot === 'object' ? td.sketch_sync_snapshot : null;
      const changed = (f: string) => {
        const v = bomNow[f];
        if (v === undefined || v === null) return false;
        if (!lastSeen) return true; // no baseline yet: behave as before and push
        return f === 'qty' ? !sameNum(lastSeen.qty, v) : !sameVal(lastSeen[f], v);
      };

      const updates: Record<string, any> = {};
      const pushed: Record<string, any> = {};
      if (changed('product_name')) { updates.item_name = bomNow.product_name; pushed.product_name = bomNow.product_name; }
      if (changed('requiredUnitType')) { updates.unit = bomNow.requiredUnitType; pushed.requiredUnitType = bomNow.requiredUnitType; }
      if (changed('category')) { updates.category = bomNow.category; pushed.category = bomNow.category; }
      if (td.remarks !== undefined) {
        if (changed('remarks')) { updates.description = td.remarks; pushed.remarks = td.remarks; }
      } else if (changed('finalize_description')) {
        updates.description = td.finalize_description; pushed.finalize_description = td.finalize_description;
      }
      if (changed('qty')) { updates.qty = bomNow.qty; pushed.qty = bomNow.qty; }

      const setKeys = Object.keys(updates);
      if (setKeys.length > 0) {
        const params = setKeys.map(k => updates[k]);
        const setSql = setKeys.map((k, i) => `${k} = $${i + 1}`).join(', ');
        await query(`UPDATE sketch_plan_items SET ${setSql} WHERE id = $${setKeys.length + 1} AND plan_id = $${setKeys.length + 2}`, [...params, sketchItemId, sketchPlanId]);
      }

      // Record what both sides now agree on, so the next sketch save does not mistake the value
      // we just pushed for a sketch edit (and bounce it back).
      const seed: any = lastSeen ? { ...lastSeen } : {};
      if (!lastSeen) for (const k of Object.keys(bomNow)) if (bomNow[k] !== undefined && bomNow[k] !== null) seed[k] = bomNow[k];
      const newSnap = { ...seed, ...pushed };
      if (!sameVal(newSnap, td.sketch_sync_snapshot)) {
        const again = await query(`SELECT table_data FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
        if (again.rows.length > 0) {
          const cur = parseTd(again.rows[0].table_data);
          await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify({ ...cur, sketch_item_id: cur.sketch_item_id || sketchItemId, sketch_sync_snapshot: newSnap }), boqItemId]);
        }
      }
      console.log(`[bom_sketch_sync] Synced BOQ item ${boqItemId} -> sketch ${sketchItemId} (${setKeys.join(', ') || 'no changes'})`);
    });
  } catch (err) {
    console.error("[bom_sketch_sync] syncBoqItemToSketch error", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// BOM delete -> sketch delete, and save-time protection of sync metadata
// ─────────────────────────────────────────────────────────────────────────────

// Called by the BOM item delete route. Removes the sketch row that belongs to the deleted BOM
// item, but only when that item's version is the one actively linked to a plan AND the sketch
// row really belongs to that plan. (A version copied from another carries the original's
// sketch ids; deleting there must not delete the other plan's rows.)
export async function deleteLinkedSketchItem(boqItemId: string, versionId: string | null, tableData: any) {
  try {
    if (!versionId) return;
    const linkRes = await query(`SELECT sketch_plan_id FROM bom_sketch_links WHERE bom_version_id = $1 AND is_active = TRUE ORDER BY linked_at DESC LIMIT 1`, [versionId]);
    if (linkRes.rows.length === 0) return;
    const sketchPlanId = linkRes.rows[0].sketch_plan_id;
    const td = parseTd(tableData);
    let sketchItemId = td?.sketch_item_id;
    if (!sketchItemId) {
      const mapRes = await query(`SELECT sketch_item_id FROM bom_item_sketch_item_map WHERE boq_item_id = $1 LIMIT 1`, [boqItemId]);
      if (mapRes.rows.length > 0) sketchItemId = mapRes.rows[0].sketch_item_id;
    }
    await withLock(`p:${sketchPlanId}`, async () => {
      if (sketchItemId) {
        await query(`DELETE FROM sketch_plan_items WHERE id = $1 AND plan_id = $2`, [sketchItemId, sketchPlanId]);
      }
      await query(`DELETE FROM bom_item_sketch_item_map WHERE boq_item_id = $1`, [boqItemId]);
    });
  } catch (err) {
    console.error("[bom_sketch_sync] deleteLinkedSketchItem error", err);
  }
}

// Some BOM saves replace a row's whole table_data with the browser's copy, which may predate a
// sync. The sync bookkeeping (which sketch row this is, and the last agreed values) is owned by
// the server, so it is carried over from the stored row instead of being taken from that copy.
export async function preserveSyncMetadata(boqItemId: string, incoming: any) {
  try {
    if (!incoming || typeof incoming !== 'object') return incoming;
    const cur = await query(`SELECT table_data FROM boq_items WHERE id = $1 LIMIT 1`, [boqItemId]);
    if (cur.rows.length === 0) return incoming;
    const c = parseTd(cur.rows[0].table_data);
    if (!c.sketch_item_id && !c.sketch_sync_snapshot) return incoming;
    const out = { ...incoming };
    if (c.sketch_item_id && !out.sketch_item_id) out.sketch_item_id = c.sketch_item_id;
    if (c.sketch_sync_snapshot) out.sketch_sync_snapshot = c.sketch_sync_snapshot;
    return out;
  } catch (err) {
    console.error("[bom_sketch_sync] preserveSyncMetadata error", err);
    return incoming;
  }
}

export async function unlinkVersionAndSketch(versionId: string, sketchPlanId: string) {
  if (!FEATURE_FLAG) return;
  try {
    await query(`UPDATE bom_sketch_links SET is_active = FALSE WHERE bom_version_id = $1 AND sketch_plan_id = $2`, [versionId, sketchPlanId]);
    console.log(`[bom_sketch_sync] Unlinked version ${versionId} and sketch ${sketchPlanId}`);
  } catch (err) { console.error("[bom_sketch_sync] unlink error", err); }
}

export default {
  linkVersionToSketchPlan,
  carryLinkToClonedVersion,
  syncSketchPlanToBoq,
  syncBoqItemToSketch,
  deleteLinkedSketchItem,
  preserveSyncMetadata,
  buildSketchIndexForVersion,
  buildSketchSnapshot,
  registerValueComputer,
  unlinkVersionAndSketch
};