/**
 * Company-side Purchase Orders (Generate PO page). Everything is saved under the company's own
 * organization_id in TWO NEW tables (org_purchase_orders, org_purchase_order_items), created
 * automatically the first time they are needed. Original tables (purchase_orders, boq_items,
 * shops, ...) are never read or written. Nothing is copied from the original side: the company
 * generates its own POs from the BOM/BOQ it holds (org_boq_versions / org_boq_items).
 *
 *   GET    /purchase-orders/preview-vendors?versionId=   suppliers found in the version
 *   GET    /purchase-orders/check-existence?versionId=   does the version already have POs
 *   POST   /purchase-orders/generate                     one PO per supplier (same rules as the original)
 *   GET    /purchase-orders[?status=]                    list
 *   GET    /purchase-orders/:id                          one PO + items + supplier details
 *   PATCH  /purchase-orders/:id/status                   status / delivery date / DC details
 *   POST   /purchase-orders/:id/approve                  approve / reject
 *   DELETE /purchase-orders/:id
 *   GET    /po-requests                                  empty list (PO requests are not enabled yet)
 *
 * Regenerating never duplicates: only DRAFT POs of the version are replaced; a supplier that already
 * has a submitted / approved PO for that version is skipped and reported.
 * Not covered yet: revise, rate reductions, merge, delivery tracker, Zoho sync, PO requests.
 */
import { ceilQty } from "../shared/ceilQty";
import type { Request, Response } from "express";
import { pool } from "./db/client";
import { mergeShops } from "./org_shared";
import { ensureBoqTables } from "./org_boq";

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
const num = (v: unknown) => {
  const n = parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
};

let ready: Promise<boolean> | null = null;
function ensurePoTables(): Promise<boolean> {
  if (!ready) {
    ready = ensureBoqTables()
      .then((ok) => {
        if (!ok) throw new Error("BOQ tables are not ready");
        return pool.query(
          `CREATE TABLE IF NOT EXISTS org_purchase_orders (
             id TEXT PRIMARY KEY,
             organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
             po_seq INTEGER NOT NULL,
             po_number TEXT NOT NULL,
             project_id TEXT NOT NULL,
             project_name TEXT,
             vendor_id TEXT,
             vendor_name TEXT,
             subtotal NUMERIC(15,2) NOT NULL DEFAULT 0,
             tax NUMERIC(15,2) NOT NULL DEFAULT 0,
             total NUMERIC(15,2) NOT NULL DEFAULT 0,
             status TEXT NOT NULL DEFAULT 'draft',
             requested_by TEXT,
             approval_comments TEXT,
             version_id TEXT,
             version_number TEXT,
             po_date TIMESTAMPTZ NOT NULL DEFAULT now(),
             delivery_date TIMESTAMPTZ,
             dc_number TEXT,
             dc_date TIMESTAMPTZ,
             delivery_status TEXT,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             UNIQUE (organization_id, po_number)
           )`,
        );
      })
      .then(() =>
        pool.query(
          `CREATE TABLE IF NOT EXISTS org_purchase_order_items (
             id TEXT PRIMARY KEY,
             organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
             po_id TEXT NOT NULL,
             material_id TEXT,
             item TEXT NOT NULL,
             description TEXT,
             unit TEXT,
             qty NUMERIC(14,2) NOT NULL,
             original_qty NUMERIC(14,2),
             rate NUMERIC(15,2) NOT NULL,
             amount NUMERIC(15,2) NOT NULL,
             hsn_code TEXT,
             sac_code TEXT,
             qty_modified BOOLEAN NOT NULL DEFAULT FALSE,
             gst_percentage NUMERIC(5,2),
             created_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
        ),
      )
      .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_po_org ON org_purchase_orders (organization_id, version_id)`))
      .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_poi_po ON org_purchase_order_items (organization_id, po_id)`))
      .then(() => true)
      .catch((err) => {
        console.error("[org-po] could not create tables:", err?.message ?? err);
        ready = null;
        return false;
      });
  }
  return ready;
}

/** The company's own shops + shared ones, same shape the Shops page uses. */
async function companyShops(orgId: number): Promise<any[]> {
  const own = (
    await pool.query(
      `SELECT id::text AS id, name, address AS location, phone AS "contactNumber", city, email, gst_no AS "gstNo",
              contact_person AS "contactPerson", FALSE AS disabled, created_at
         FROM org_shops WHERE organization_id = $1`,
      [orgId],
    )
  ).rows;
  return mergeShops(orgId, own);
}

/** Shop names with a quantity, read from the product lines of a BOM/BOQ version. */
function shopNamesOf(items: any[]): Set<string> {
  const names = new Set<string>();
  const take = (lines: any[]) => {
    for (const l of lines) {
      const q = num(l.qty || l.quantity || l.requiredQty || l.baseQty || 0);
      const n = l.shop_name || l.shopName;
      if (q > 0 && typeof n === "string" && n.trim()) names.add(n.trim());
    }
  };
  for (const row of items) {
    const td = parseTd(row.table_data);
    if (td.materialLines && td.targetRequiredQty !== undefined) {
      if (Array.isArray(td.materialLines)) take(td.materialLines);
      if (Array.isArray(td.step11_items)) take(td.step11_items.filter((i: any) => i.manual === true));
    } else if (Array.isArray(td.step11_items)) take(td.step11_items);
    else if (Array.isArray(td.materialLines)) take(td.materialLines);
    else if (Array.isArray(td.rows)) take(td.rows);
    else if (Array.isArray(td.items)) take(td.items);
  }
  return names;
}

const flatten = (items: any[]): any[] => {
  const out: any[] = [];
  for (const it of items) {
    if (Array.isArray(it.step11_items) && it.step11_items.length > 0) out.push(...flatten(it.step11_items));
    else out.push(it);
  }
  return out;
};

/** Same quantity / rate rules as the original generator, so the PO matches the BOM exactly. */
function linesOf(td: any): any[] {
  let lines: any[] = [];
  if (td.materialLines && td.targetRequiredQty !== undefined) {
    const base = Number(td.baseRequiredQty || td.configBasis?.baseRequiredQty || 1);
    const target = Number(td.targetRequiredQty) || 0;
    if (Array.isArray(td.materialLines)) {
      for (const l of td.materialLines) {
        const baseQty = Number(l.baseQty || l.qty || 0);
        const applyR = l.apply_rounding !== undefined ? Boolean(l.apply_rounding) : l.applyRounding !== undefined ? Boolean(l.applyRounding) : true;
        const applyW = l.applyWastage !== false;
        let defaultW = 0;
        if (td.configBasis?.wastagePctDefault !== undefined) defaultW = Number(td.configBasis.wastagePctDefault) / 100;
        const rowWRaw = l.wastagePct !== undefined ? Number(l.wastagePct) : NaN;
        const rowW = !isNaN(rowWRaw) ? rowWRaw / 100 : undefined;
        const wUsed = applyW ? (rowW !== undefined ? rowW : defaultW) : 0;
        const frozen = l.freezeAndEdit === true || l.freezeAndEdit === "true" || l.freezeAndEdit === 1 || l.freeze_and_edit === true || l.freeze_and_edit === "true" || l.freeze_and_edit === 1;
        const eff = baseQty + baseQty * wUsed;
        const roundedAtBasis = applyR ? ceilQty(eff) : eff;
        const perUnit = base > 0 ? roundedAtBasis / base : 0;
        const scaled = frozen ? roundedAtBasis : Number((perUnit * target).toFixed(2));
        const qty = frozen ? roundedAtBasis : applyR ? ceilQty(scaled) : scaled;
        const rate = Number(l.supply_rate || l.supplyRate || 0) + Number(l.install_rate || l.installRate || 0);
        lines.push({ ...l, qty, rate, amount: Number((qty * rate).toFixed(2)), item: l.name || l.material_name || "Unknown Item" });
      }
    }
    if (Array.isArray(td.step11_items)) {
      for (const it of td.step11_items.filter((i: any) => i.manual === true)) {
        const qty = Number(it.qty || 0);
        const rate = Number(it.supply_rate || it.supplyRate || 0) + Number(it.install_rate || it.installRate || 0);
        lines.push({ ...it, qty, rate, amount: Number((qty * rate).toFixed(2)), item: it.title || it.name || "Unknown Item" });
      }
    }
  } else {
    if (Array.isArray(td.step11_items)) lines = flatten(td.step11_items);
    else if (Array.isArray(td.materialLines)) lines = flatten(td.materialLines);
    else if (Array.isArray(td.rows)) lines = flatten(td.rows);
    else if (Array.isArray(td.items)) lines = flatten(td.items);
    if (lines.length === 1 && typeof td.finalize_description === "string" && td.finalize_description.trim() !== "") {
      lines[0] = { ...lines[0], description: td.finalize_description };
    }
  }
  return lines;
}

type Ctx = { orgId: number; userName: string; method: string; path: string; req: Request; res: Response };

async function versionItems(orgId: number, versionId: string) {
  return (await pool.query(`SELECT id, estimator, table_data FROM org_boq_items WHERE organization_id = $1 AND version_id = $2 ORDER BY sort_order, created_at`, [orgId, versionId])).rows;
}

async function generate(c: Ctx) {
  const { orgId, res } = c;
  const { projectId, versionId, versionNumber, shopFilter } = c.req.body ?? {};
  if (!projectId || !versionId) return void res.status(400).json({ message: "Project ID and Version ID are required" });
  const ver = (await pool.query(`SELECT id, project_id, project_name, version_number FROM org_boq_versions WHERE id = $1 AND organization_id = $2`, [String(versionId), orgId])).rows[0];
  if (!ver || String(ver.project_id) !== String(projectId)) return void res.status(404).json({ message: "Version not found" });
  const items = await versionItems(orgId, ver.id);
  if (items.length === 0) return void res.status(404).json({ message: "No items found for this BOM version" });

  const allowed: Set<string> | null = Array.isArray(shopFilter) && shopFilter.length > 0 ? new Set(shopFilter.map((s: string) => String(s).toLowerCase().trim())) : null;

  const groups: Record<string, any[]> = {};
  for (const row of items) {
    const td = parseTd(row.table_data);
    for (const line of linesOf(td)) {
      if (parseFloat(line.qty || line.quantity || line.requiredQty || 0) <= 0) continue;
      const vendor = String(line.shop_name || line.shopName || "unassigned").trim();
      (groups[vendor] ??= []).push({ ...line, boq_item_id: row.id, hsn_code: line.hsn_code || td.hsn_sac_code || td.hsn_code || null, sac_code: line.sac_code || td.sac_code || null });
    }
  }

  const shops = await companyShops(orgId);
  const shopByName = new Map(shops.map((s: any) => [String(s.name).trim().toLowerCase(), s]));

  const client = await pool.connect();
  const generated: any[] = [];
  const skipped: string[] = [];
  try {
    await client.query("BEGIN");
    // one generation at a time per company, so PO numbers and "replace drafts" can never collide
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`org-po:${orgId}`]);
    // only DRAFT POs of this version are replaced; submitted / approved ones are kept
    const drafts = (await client.query(`SELECT id FROM org_purchase_orders WHERE organization_id = $1 AND version_id = $2 AND status = 'draft'`, [orgId, ver.id])).rows.map((r: any) => r.id);
    if (drafts.length) {
      await client.query(`DELETE FROM org_purchase_order_items WHERE organization_id = $1 AND po_id = ANY($2::text[])`, [orgId, drafts]);
      await client.query(`DELETE FROM org_purchase_orders WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, drafts]);
    }
    const kept = new Set((await client.query(`SELECT lower(trim(vendor_name)) AS v FROM org_purchase_orders WHERE organization_id = $1 AND version_id = $2`, [orgId, ver.id])).rows.map((r: any) => r.v));
    let seq = Number((await client.query(`SELECT COALESCE(MAX(po_seq),0) AS m FROM org_purchase_orders WHERE organization_id = $1`, [orgId])).rows[0].m);

    for (const [vendorName, lines] of Object.entries(groups)) {
      if (vendorName === "unassigned") continue;
      const key = vendorName.toLowerCase().trim();
      if (allowed && !allowed.has(key)) continue;
      if (kept.has(key)) {
        skipped.push(vendorName);
        continue;
      }
      const shop = shopByName.get(key);
      const vendorId = shop?.id ?? vendorName;

      const agg = new Map<string, any>();
      for (const it of lines) {
        const name = String(it.item || it.material_name || it.title || it.name || "Unknown Item").trim();
        const mid = it.material_id || it.materialId || it.id || null;
        const desc = String(it.description || it.location || "").trim().toLowerCase();
        const k = mid ? String(mid) : `${name.toLowerCase()}::${desc}`;
        const qty = parseFloat(it.qty || it.quantity || 0) || 0;
        const ex = agg.get(k);
        if (ex) {
          ex._qty += qty;
          continue;
        }
        const useAmended = it.po_use_amended_rate === true;
        const orig = !useAmended && it.original_rate !== undefined && it.original_rate !== null ? parseFloat(it.original_rate) : null;
        const supply = orig !== null ? orig : parseFloat(it.supply_rate || it.supplyRate || it.rate || 0) || 0;
        const install = orig !== null ? 0 : parseFloat(it.install_rate || it.installRate || 0) || 0;
        agg.set(k, { ...it, _qty: qty, _rate: supply + install, _name: name, _mid: mid });
      }

      seq += 1;
      const poId = newId("po");
      const poNumber = `PO-${String(seq).padStart(4, "0")}`;
      let total = 0;
      for (const it of Array.from(agg.values())) {
        const amount = Number((it._qty * it._rate).toFixed(2));
        total += amount;
        await client.query(
          `INSERT INTO org_purchase_order_items (id, organization_id, po_id, material_id, item, description, unit, qty, original_qty, rate, amount, hsn_code, sac_code, qty_modified, gst_percentage)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12,FALSE,$13)`,
          [newId("poi"), orgId, poId, it._mid ? String(it._mid) : null, it._name, it.description || it.location || null, it.unit || null, it._qty, it._rate, amount, it.hsn_code || it.hsn_sac_code || null, it.sac_code || null, it.tax_rate ?? it.gst_percentage ?? 18],
        );
      }
      await client.query(
        `INSERT INTO org_purchase_orders (id, organization_id, po_seq, po_number, project_id, project_name, vendor_id, vendor_name, status, total, subtotal, version_id, version_number, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$9,$10,$11,$12)`,
        [poId, orgId, seq, poNumber, String(projectId), ver.project_name, String(vendorId), vendorName, Number(total.toFixed(2)), ver.id, String(versionNumber ?? ver.version_number ?? ""), c.userName],
      );
      generated.push({ id: poId, poNumber, vendorId, totalAmount: Number(total.toFixed(2)) });
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  res.json({
    message: "Purchase orders generated successfully",
    generatedCount: generated.length,
    orders: generated,
    ...(skipped.length ? { skippedVendors: skipped, note: "These suppliers already have a submitted or approved PO for this version and were not generated again." } : {}),
  });
}

export async function handleOrgPurchaseOrders(c: Ctx): Promise<boolean> {
  const { method: m, path: p, res, orgId } = c;
  if (m === "GET" && p === "/po-requests") {
    res.json({ poRequests: [] });
    return true;
  }
  const mm = p.match(/^\/purchase-orders(?:\/([^/]+)(?:\/([a-z-]+))?)?$/);
  if (!mm) return false;
  const id = mm[1] ? decodeURIComponent(mm[1]) : "";
  const sub = mm[2] ?? "";
  const known =
    (m === "GET" && (!id || id === "preview-vendors" || id === "check-existence" || (id && !sub))) ||
    (m === "POST" && id === "generate" && !sub) ||
    (m === "PATCH" && sub === "status") ||
    (m === "POST" && sub === "approve") ||
    (m === "DELETE" && id && !sub);
  if (!known) return false;

  if (!(await ensurePoTables())) {
    res.status(500).json({ message: "Purchase order storage is not ready yet. Please try again." });
    return true;
  }
  const q = c.req.query;
  const body = c.req.body ?? {};

  if (m === "GET" && id === "preview-vendors") {
    const versionId = String(q.versionId ?? "");
    if (!versionId) return void res.status(400).json({ message: "versionId is required" }), true;
    const names = Array.from(shopNamesOf(await versionItems(orgId, versionId)));
    if (names.length === 0) return void res.json({ vendors: [] }), true;
    const shops = await companyShops(orgId);
    const by = new Map(shops.map((s: any) => [String(s.name).trim().toLowerCase(), s]));
    res.json({ vendors: names.map((n) => { const s = by.get(n.toLowerCase()); return s ? { id: s.id, name: s.name, location: s.location } : { id: null, name: n, location: null }; }) });
    return true;
  }
  if (m === "GET" && id === "check-existence") {
    const versionId = String(q.versionId ?? "");
    if (!versionId) return void res.status(400).json({ message: "Version ID is required" }), true;
    const r = await pool.query(`SELECT 1 FROM org_purchase_orders WHERE organization_id = $1 AND version_id = $2 LIMIT 1`, [orgId, versionId]);
    res.json({ exists: (r.rowCount ?? 0) > 0 });
    return true;
  }
  if (m === "POST" && id === "generate") {
    await generate(c);
    return true;
  }
  if (m === "GET" && !id) {
    const params: any[] = [orgId];
    let w = `WHERE organization_id = $1`;
    if (q.status) {
      params.push(String(q.status));
      w += ` AND status = $2`;
    }
    const r = await pool.query(
      `SELECT po.*, po.total AS total_amount,
              (SELECT STRING_AGG(item, ' ') FROM org_purchase_order_items i WHERE i.po_id = po.id AND i.organization_id = po.organization_id) AS materials_list,
              COALESCE((SELECT v.is_last_final FROM org_boq_versions v WHERE v.id = po.version_id AND v.organization_id = po.organization_id), TRUE) AS is_current_final_version
         FROM org_purchase_orders po ${w} ORDER BY po.created_at DESC`,
      params,
    );
    res.json({ purchaseOrders: r.rows });
    return true;
  }
  if (m === "GET" && id) {
    const po = (await pool.query(
      `SELECT po.*, po.total AS total_amount, p.client AS project_client, p.location AS project_location
         FROM org_purchase_orders po LEFT JOIN org_projects p ON p.organization_id = po.organization_id AND p.id::text = po.project_id
        WHERE po.id = $1 AND po.organization_id = $2`,
      [id, orgId],
    )).rows[0];
    if (!po) return void res.status(404).json({ message: "Purchase order not found" }), true;
    const shops = await companyShops(orgId);
    const s = shops.find((x: any) => String(x.id) === String(po.vendor_id) || String(x.name).trim().toLowerCase() === String(po.vendor_name ?? "").trim().toLowerCase());
    const items = (await pool.query(`SELECT * FROM org_purchase_order_items WHERE po_id = $1 AND organization_id = $2 ORDER BY created_at ASC`, [id, orgId])).rows;
    res.json({
      purchaseOrder: { ...po, vendor_location: s?.location ?? null, vendor_city: s?.city ?? null, vendor_gstin: s?.gstNo ?? null, vendor_phone: s?.contactNumber ?? null },
      items,
      relatedPos: [],
      parentItems: [],
      bomItems: [],
      rateReductions: [],
    });
    return true;
  }
  if (m === "PATCH" && sub === "status") {
    const sets: string[] = [];
    const vals: any[] = [id, orgId];
    const add = (col: string, v: unknown) => (vals.push(v), sets.push(`${col} = $${vals.length}`));
    if (body.status !== undefined) {
      add("status", String(body.status));
      if (body.status === "delivered") add("delivery_status", "completed");
    }
    if (body.delivery_date !== undefined) add("delivery_date", body.delivery_date || null);
    if (body.dc_number !== undefined) add("dc_number", body.dc_number || null);
    if (body.dc_date !== undefined) add("dc_date", body.dc_date || null);
    if (!sets.length) return void res.status(400).json({ message: "No fields to update" }), true;
    const r = await pool.query(`UPDATE org_purchase_orders SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING *`, vals);
    if (!r.rows[0]) res.status(404).json({ message: "Purchase order not found" });
    else res.json({ purchaseOrder: r.rows[0] });
    return true;
  }
  if (m === "POST" && sub === "approve") {
    const approve = !!body.approve;
    const status = approve ? "approved" : "rejected";
    const r = await pool.query(
      `UPDATE org_purchase_orders SET status = $3, approval_comments = CASE WHEN $4::boolean THEN COALESCE($5::text, approval_comments) ELSE $5::text END, updated_at = now()
        WHERE id = $1 AND organization_id = $2 RETURNING *`,
      [id, orgId, status, approve, body.comment || null],
    );
    if (!r.rows[0]) res.status(404).json({ message: "Purchase order not found" });
    else res.json({ message: `Purchase order ${status} successfully`, purchaseOrder: r.rows[0] });
    return true;
  }
  if (m === "DELETE" && id) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM org_purchase_order_items WHERE po_id = $1 AND organization_id = $2`, [id, orgId]);
      const r = await client.query(`DELETE FROM org_purchase_orders WHERE id = $1 AND organization_id = $2 RETURNING id`, [id, orgId]);
      await client.query(r.rows[0] ? "COMMIT" : "ROLLBACK");
      if (r.rows[0]) res.json({ message: "Purchase order deleted successfully" });
      else res.status(404).json({ message: "Purchase order not found" });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return true;
  }
  return false;
}