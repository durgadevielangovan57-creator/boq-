import type { Express, Request, Response, NextFunction } from "express";
import { query } from "./db/client";
import { authMiddleware } from "./middleware";
import { pairChanges, reasonFor } from "./po_change_history";

/**
 * =====================================================================
 * PO BUDGET & ACTIVITY TRACKER  (completely additive)
 * ---------------------------------------------------------------------
 * 1. BUDGET  - when POs are generated from a BOQ version, a snapshot of
 *    what was generated (per material: qty, rate, amount) becomes the
 *    BUDGET for that version. The tracker then compares the budget with
 *    what the live POs of that version currently commit, so you can see
 *    utilised / remaining / overage (and whether overage came from qty
 *    or from rate).
 * 2. ACTIVITY - every create / edit / revise / status change / delete of
 *    a PO is recorded: who, when, and what exactly changed (old -> new).
 *
 * How it hooks in WITHOUT touching any existing handler:
 *   - `poActivityMiddleware` is mounted once. It only OBSERVES: it reads
 *     the PO before the request, lets the existing handler run untouched,
 *     and after a successful (2xx) response it diffs and records.
 *   - Everything here is wrapped in try/catch; a failure in tracking can
 *     never fail or slow the original request's response.
 *   - It creates its own tables (po_budget_snapshots, po_budget_lines,
 *     po_activity_log) and never alters existing ones.
 * =====================================================================
 */

type Runner = { query: (text: string, params?: any[]) => Promise<any> };
const db: Runner = { query: (t, p) => query(t, p) };

// ---------------------------------------------------------------- tables
let tablesReady: Promise<void> | null = null;
export function ensurePoBudgetTables(): Promise<void> {
    if (!tablesReady) {
        tablesReady = (async () => {
            await query(`
                CREATE TABLE IF NOT EXISTS po_budget_snapshots (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    project_id TEXT NOT NULL,
                    version_id TEXT NOT NULL,
                    version_number TEXT,
                    generation INTEGER NOT NULL DEFAULT 1,
                    source TEXT NOT NULL DEFAULT 'generated', -- generated | reconstructed
                    total_budget NUMERIC(15,2) NOT NULL DEFAULT 0,
                    created_by TEXT,
                    created_by_name TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )`);
            await query(`CREATE INDEX IF NOT EXISTS idx_po_budget_snap_ver ON po_budget_snapshots(project_id, version_id)`);
            await query(`
                CREATE TABLE IF NOT EXISTS po_budget_lines (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    snapshot_id UUID NOT NULL REFERENCES po_budget_snapshots(id) ON DELETE CASCADE,
                    item_key TEXT NOT NULL,
                    material_id TEXT,
                    item_name TEXT,
                    description TEXT,
                    unit TEXT,
                    vendor_name TEXT,
                    budget_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
                    budget_rate NUMERIC(15,2) NOT NULL DEFAULT 0,
                    budget_amount NUMERIC(15,2) NOT NULL DEFAULT 0
                )`);
            await query(`CREATE INDEX IF NOT EXISTS idx_po_budget_lines_snap ON po_budget_lines(snapshot_id)`);
            await query(`
                CREATE TABLE IF NOT EXISTS po_activity_log (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    po_id TEXT,
                    po_number TEXT,
                    project_id TEXT,
                    project_name TEXT,
                    version_id TEXT,
                    vendor_name TEXT,
                    action TEXT NOT NULL,
                    item_name TEXT,
                    field TEXT,
                    old_value TEXT,
                    new_value TEXT,
                    amount_impact NUMERIC(15,2),
                    reason TEXT,
                    summary TEXT,
                    actor_id TEXT,
                    actor_name TEXT,
                    actor_role TEXT,
                    http_method TEXT,
                    route TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )`);
            await query(`CREATE INDEX IF NOT EXISTS idx_po_activity_project ON po_activity_log(project_id, created_at DESC)`);
            await query(`CREATE INDEX IF NOT EXISTS idx_po_activity_po ON po_activity_log(po_id)`);
        })().catch((e) => {
            tablesReady = null;
            throw e;
        });
    }
    return tablesReady;
}

// --------------------------------------------------------------- helpers
const num = (v: any) => {
    const n = parseFloat(String(v ?? "0"));
    return Number.isFinite(n) ? n : 0;
};
const r2 = (n: number) => Math.round(n * 100) / 100;
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);
const baseOf = (poNumber: string) => String(poNumber || "").replace(/-(R\d+|Deferred\d+)$/, "");
const isDeferredNo = (poNumber: string) => /-Deferred\d+$/.test(String(poNumber || ""));

/** Same identity rule PO generation uses to merge identical lines. */
const itemKey = (row: { material_id?: any; item?: any; description?: any }) =>
    row.material_id && String(row.material_id).trim() !== ""
        ? String(row.material_id)
        : `${norm(row.item)}::${norm(row.description)}`;

const nameCache = new Map<string, string>();
async function actorOf(user: any): Promise<{ id: string | null; name: string | null; role: string | null }> {
    if (!user) return { id: null, name: null, role: null };
    const id = user.id != null ? String(user.id) : null;
    let name: string | null = user.fullName || user.full_name || null;
    if (!name && id) {
        if (nameCache.has(id)) name = nameCache.get(id)!;
        else {
            try {
                const r = await query(`SELECT full_name FROM users WHERE id::text = $1 LIMIT 1`, [id]);
                name = r.rows[0]?.full_name || null;
                if (name) nameCache.set(id, name);
            } catch {
                /* ignore */
            }
        }
    }
    return { id, name: name || user.username || null, role: user.role || null };
}

interface PoSnap {
    header: Record<string, any>;
    items: any[];
}
async function loadPo(poId: string): Promise<PoSnap | null> {
    const h = await query(`SELECT * FROM purchase_orders WHERE id::text = $1`, [poId]);
    if (h.rows.length === 0) return null;
    const it = await query(`SELECT * FROM purchase_order_items WHERE po_id::text = $1 ORDER BY created_at, id`, [poId]);
    return { header: h.rows[0], items: it.rows };
}

interface ActivityRow {
    action: string;
    itemName?: string | null;
    field?: string | null;
    oldValue?: string | null;
    newValue?: string | null;
    amountImpact?: number | null;
    reason?: string | null;
    summary: string;
}

async function writeActivity(
    po: { id?: any; po_number?: any; project_id?: any; project_name?: any; version_id?: any; vendor_name?: any },
    rows: ActivityRow[],
    ctx: { actor: { id: string | null; name: string | null; role: string | null }; method: string; route: string }
) {
    if (rows.length === 0) return;
    await ensurePoBudgetTables();
    for (const r of rows) {
        await query(
            `INSERT INTO po_activity_log
               (po_id, po_number, project_id, project_name, version_id, vendor_name, action, item_name, field,
                old_value, new_value, amount_impact, reason, summary, actor_id, actor_name, actor_role, http_method, route)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
            [
                po.id != null ? String(po.id) : null,
                po.po_number ?? null,
                po.project_id != null ? String(po.project_id) : null,
                po.project_name ?? null,
                po.version_id != null ? String(po.version_id) : null,
                po.vendor_name ?? null,
                r.action,
                r.itemName ?? null,
                r.field ?? null,
                r.oldValue ?? null,
                r.newValue ?? null,
                r.amountImpact ?? null,
                r.reason ?? null,
                r.summary,
                ctx.actor.id,
                ctx.actor.name,
                ctx.actor.role,
                ctx.method,
                ctx.route,
            ]
        );
    }
}

// ------------------------------------------------------------ diffing
const HEADER_FIELDS: Array<[string, string]> = [
    ["status", "Status"],
    ["vendor_name", "Vendor"],
    ["delivery_date", "Delivery date"],
    ["payment_terms", "Payment terms"],
    ["shipping_address", "Shipping address"],
    ["delivery_address", "Delivery address"],
    ["notes", "Notes"],
    ["reference_number", "Reference no."],
    ["total", "Total"],
];
const ITEM_FIELDS: Array<[string, string]> = [
    ["description", "Description"],
    ["unit", "Unit"],
    ["gst_percentage", "GST %"],
    ["hsn_code", "HSN code"],
];

const show = (v: any) => {
    if (v === null || v === undefined || v === "") return "—";
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v);
};
const sameVal = (a: any, b: any) => {
    const x = a instanceof Date ? a.toISOString().slice(0, 10) : a;
    const y = b instanceof Date ? b.toISOString().slice(0, 10) : b;
    if (x == null || x === "") return y == null || y === "";
    if (y == null || y === "") return false;
    const nx = Number(x), ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny) && String(x).trim() !== "" && String(y).trim() !== "") return Math.abs(nx - ny) < 0.005;
    return String(x).trim() === String(y).trim();
};

function diffPo(before: PoSnap, after: PoSnap, matchBy: "id" | "key", reasons?: Record<string, string>, fallbackReason?: string): ActivityRow[] {
    const out: ActivityRow[] = [];

    // ---- header fields
    for (const [col, label] of HEADER_FIELDS) {
        if (!(col in before.header) && !(col in after.header)) continue;
        if (sameVal(before.header[col], after.header[col])) continue;
        const isStatus = col === "status";
        out.push({
            action: isStatus ? "status_changed" : "field_changed",
            field: label,
            oldValue: show(before.header[col]),
            newValue: show(after.header[col]),
            reason: fallbackReason || null,
            summary: `${label} changed from ${show(before.header[col])} to ${show(after.header[col])}`,
        });
    }

    // ---- line items
    const keyOf = (r: any) => (matchBy === "id" ? String(r.id) : itemKey(r));
    const afterMap = new Map<string, any>();
    for (const r of after.items) afterMap.set(keyOf(r), r);
    const beforeMap = new Map<string, any>();
    for (const r of before.items) beforeMap.set(keyOf(r), r);

    const shape = (r: any) => ({ name: String(r.item || ""), qty: num(r.qty), rate: num(r.rate), amount: num(r.amount) });
    const pairs: Array<{ before: any; after: any; b?: any; a?: any }> = [];
    for (const [k, b] of Array.from(beforeMap.entries())) pairs.push({ before: shape(b), after: afterMap.has(k) ? shape(afterMap.get(k)) : null, b, a: afterMap.get(k) });
    for (const [k, a] of Array.from(afterMap.entries())) if (!beforeMap.has(k)) pairs.push({ before: null, after: shape(a), a });

    for (const c of pairChanges(pairs.map((p) => ({ before: p.before, after: p.after })))) {
        const reason = reasonFor(reasons, c) || fallbackReason || null;
        const impact = r2(num(c.newAmount) - num(c.oldAmount));
        if (c.type === "item_added") {
            out.push({ action: "item_added", itemName: c.itemName, newValue: `Qty ${c.newQty} × ₹${c.newRate}`, amountImpact: impact, reason, summary: `Added "${c.itemName}" (Qty ${c.newQty} × ₹${c.newRate})` });
        } else if (c.type === "item_removed") {
            out.push({ action: "item_removed", itemName: c.itemName, oldValue: `Qty ${c.oldQty} × ₹${c.oldRate}`, amountImpact: impact, reason, summary: `Removed "${c.itemName}" (Qty ${c.oldQty} × ₹${c.oldRate})` });
        } else if (c.type === "qty_increased" || c.type === "qty_decreased") {
            out.push({ action: c.type, itemName: c.itemName, field: "Qty", oldValue: String(c.oldQty), newValue: String(c.newQty), amountImpact: impact, reason, summary: `Qty of "${c.itemName}" ${c.type === "qty_increased" ? "increased" : "decreased"} from ${c.oldQty} to ${c.newQty}` });
        } else if (c.type === "rate_changed") {
            out.push({ action: "rate_changed", itemName: c.itemName, field: "Rate", oldValue: `₹${c.oldRate}`, newValue: `₹${c.newRate}`, amountImpact: impact, reason, summary: `Rate of "${c.itemName}" changed from ₹${c.oldRate} to ₹${c.newRate}` });
        }
    }

    // other per-item fields (description / unit / GST / HSN) for items present on both sides
    for (const [k, b] of Array.from(beforeMap.entries())) {
        const a = afterMap.get(k);
        if (!a) continue;
        for (const [col, label] of ITEM_FIELDS) {
            // a revision re-creates its lines, so only the description is comparable there
            if (matchBy === "key" && col !== "description") continue;
            if (sameVal(b[col], a[col])) continue;
            out.push({
                action: "field_changed",
                itemName: String(a.item || b.item || ""),
                field: label,
                oldValue: show(b[col]),
                newValue: show(a[col]),
                reason: fallbackReason || null,
                summary: `${label} of "${a.item || b.item}" changed from ${show(b[col])} to ${show(a[col])}`,
            });
        }
    }
    // The PO total moving is already explained by the item rows above.
    const hasItemRows = out.some((r) => r.itemName);
    return hasItemRows ? out.filter((r) => r.field !== "Total") : out;
}

// -------------------------------------------------------------- budget
interface BudgetLine {
    key: string;
    material_id: string | null;
    item: string;
    description: string | null;
    unit: string | null;
    vendor: string | null;
    qty: number;
    rate: number;
    amount: number;
}

/** Aggregates PO item rows into one line per material key. */
function aggregateLines(rows: any[], qtyOf: (r: any) => number): BudgetLine[] {
    const map = new Map<string, BudgetLine>();
    for (const r of rows) {
        const key = itemKey(r);
        const qty = qtyOf(r);
        const rate = num(r.rate);
        const cur = map.get(key);
        if (!cur) {
            map.set(key, {
                key,
                material_id: r.material_id ? String(r.material_id) : null,
                item: String(r.item || ""),
                description: r.description || null,
                unit: r.unit || null,
                vendor: r.vendor_name || null,
                qty,
                rate,
                amount: r2(qty * rate),
            });
        } else {
            cur.qty += qty;
            cur.amount = r2(cur.amount + qty * rate);
            cur.rate = cur.qty > 0 ? r2(cur.amount / cur.qty) : cur.rate; // weighted average
        }
    }
    return Array.from(map.values());
}

async function insertSnapshot(
    projectId: string,
    versionId: string,
    versionNumber: string | null,
    lines: BudgetLine[],
    source: "generated" | "reconstructed",
    actor: { id: string | null; name: string | null }
) {
    const gen = await query(`SELECT COALESCE(MAX(generation),0)+1 AS g FROM po_budget_snapshots WHERE project_id = $1 AND version_id = $2`, [projectId, versionId]);
    const total = r2(lines.reduce((s, l) => s + l.amount, 0));
    const snap = await query(
        `INSERT INTO po_budget_snapshots (project_id, version_id, version_number, generation, source, total_budget, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [projectId, versionId, versionNumber, Number(gen.rows[0].g), source, total, actor.id, actor.name]
    );
    const snapId = snap.rows[0].id;
    for (const l of lines) {
        await query(
            `INSERT INTO po_budget_lines (snapshot_id, item_key, material_id, item_name, description, unit, vendor_name, budget_qty, budget_rate, budget_amount)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [snapId, l.key, l.material_id, l.item, l.description, l.unit, l.vendor, l.qty, l.rate, l.amount]
        );
    }
    return { snapId, total, generation: Number(gen.rows[0].g) };
}

/** Root POs of a version = the ones carrying version_id (generated / merged). */
async function rootPosOfVersion(projectId: string, versionId: string) {
    const r = await query(
        `SELECT po.*, COALESCE(po.vendor_name, po.vendor_id) AS vendor_name_x
           FROM purchase_orders po
          WHERE po.project_id::text = $1 AND po.version_id::text = $2`,
        [projectId, versionId]
    );
    return r.rows;
}

async function itemsOfPos(poIds: string[]) {
    if (poIds.length === 0) return [];
    const r = await query(`SELECT * FROM purchase_order_items WHERE po_id::text = ANY($1::text[])`, [poIds]);
    return r.rows;
}

async function recordBudgetSnapshotFromGeneratedPos(projectId: string, versionId: string, versionNumber: string | null, actor: { id: string | null; name: string | null }) {
    const pos = await rootPosOfVersion(projectId, versionId);
    if (pos.length === 0) return null;
    const vendorOf = new Map(pos.map((p: any) => [String(p.id), p.vendor_name_x]));
    const items = (await itemsOfPos(pos.map((p: any) => String(p.id)))).map((i: any) => ({ ...i, vendor_name: vendorOf.get(String(i.po_id)) }));
    const lines = aggregateLines(items, (r) => num(r.original_qty ?? r.qty));
    return insertSnapshot(projectId, versionId, versionNumber, lines, "generated", actor);
}

async function loadActiveBudget(projectId: string, versionId: string) {
    let snap = await query(
        `SELECT * FROM po_budget_snapshots WHERE project_id = $1 AND version_id = $2 ORDER BY generation DESC LIMIT 1`,
        [projectId, versionId]
    );
    if (snap.rows.length === 0) {
        // Version was generated before this feature existed: rebuild from the original PO lines.
        const pos = await rootPosOfVersion(projectId, versionId);
        if (pos.length === 0) return null;
        const vendorOf = new Map(pos.map((p: any) => [String(p.id), p.vendor_name_x]));
        const items = (await itemsOfPos(pos.map((p: any) => String(p.id)))).map((i: any) => ({ ...i, vendor_name: vendorOf.get(String(i.po_id)) }));
        const lines = aggregateLines(items, (r) => num(r.original_qty ?? r.qty));
        await insertSnapshot(projectId, versionId, String(pos[0].version_number ?? ""), lines, "reconstructed", { id: null, name: null });
        snap = await query(
            `SELECT * FROM po_budget_snapshots WHERE project_id = $1 AND version_id = $2 ORDER BY generation DESC LIMIT 1`,
            [projectId, versionId]
        );
    }
    const lines = await query(`SELECT * FROM po_budget_lines WHERE snapshot_id = $1`, [snap.rows[0].id]);
    return { snapshot: snap.rows[0], lines: lines.rows };
}

// ---------------------------------------------------------- the report
async function buildBudgetReport(projectId: string, versionId: string, opts: { excludePoId?: string } = {}) {
    await ensurePoBudgetTables();
    const budget = await loadActiveBudget(projectId, versionId);
    if (!budget) return null;

    // Family of POs for this version: roots + their -R# revisions + -Deferred# POs.
    const roots = await rootPosOfVersion(projectId, versionId);
    const bases = Array.from(new Set<string>(roots.map((p: any) => baseOf(p.po_number))));
    const family = new Map<string, any>();
    for (const b of bases) {
        const rows = await query(
            `SELECT po.*, COALESCE(po.vendor_name, po.vendor_id) AS vendor_name_x
               FROM purchase_orders po
              WHERE po.project_id::text = $1
                AND (po.po_number = $2 OR po.po_number LIKE $3 ESCAPE '\\' OR po.po_number LIKE $4 ESCAPE '\\')`,
            [projectId, b, escapeLike(b) + "-R%", escapeLike(b) + "-Deferred%"]
        );
        for (const r of rows.rows) family.set(String(r.id), r);
    }
    const all = Array.from(family.values());
    const isDeferred = (p: any) => isDeferredNo(p.po_number);
    const isLive = (p: any) => !isDeferred(p) && !["revised", "rejected"].includes(String(p.status || "").toLowerCase());
    const livePos = all.filter(isLive);
    // Direct / manual POs of the project (no BOQ version) are real spend too, so they count
    // against the budget: items matching a budget line use it, the rest show as "unbudgeted".
    const directLive = await query(
        `SELECT po.*, COALESCE(po.vendor_name, po.vendor_id) AS vendor_name_x
           FROM purchase_orders po
          WHERE po.project_id::text = $1 AND (po.version_id IS NULL OR po.version_id::text = '')
            AND COALESCE(to_jsonb(po)->>'source','') = 'manual'
            AND LOWER(COALESCE(po.status,'')) NOT IN ('revised','rejected')
            AND po.po_number NOT LIKE '%-Deferred%'`,
        [projectId]
    );
    const directIds = new Set<string>();
    for (const d of directLive.rows) {
        // When a direct PO is being edited, its own current lines must not count against itself.
        if (opts.excludePoId && String(d.id) === String(opts.excludePoId)) continue;
        if (!family.has(String(d.id))) {
            all.push(d);
            livePos.push(d);
            directIds.add(String(d.id));
        }
    }
    const deferredPos = all.filter((p) => isDeferred(p) && !["revised", "rejected"].includes(String(p.status || "").toLowerCase()));

    const liveItems = await itemsOfPos(livePos.map((p) => String(p.id)));
    const defItems = await itemsOfPos(deferredPos.map((p) => String(p.id)));
    const vendorOf = new Map(all.map((p) => [String(p.id), p.vendor_name_x]));

    const used = aggregateLines(
        liveItems.map((i: any) => ({ ...i, vendor_name: vendorOf.get(String(i.po_id)) })),
        (r) => num(r.qty)
    );
    const usedMap = new Map(used.map((u) => [u.key, u]));
    const budMap = new Map<string, any>(budget.lines.map((l: any) => [l.item_key, l]));

    // GST-inclusive figures (shown next to the before-tax ones; the budget comparison itself
    // stays before tax). Used side: each live item's own GST %. Budget side: the GST % that
    // the version's root POs carry for the same material.
    const gstFactor = (r: any) => 1 + num(r.gst_percentage) / 100;
    const usedTaxMap = new Map<string, number>();
    for (const i of liveItems as any[]) {
        const k = itemKey(i);
        usedTaxMap.set(k, (usedTaxMap.get(k) || 0) + num(i.qty) * num(i.rate) * gstFactor(i));
    }
    const rootItemsForTax = await itemsOfPos(roots.map((p: any) => String(p.id)));
    const budTaxAgg = new Map<string, { amt: number; tax: number }>();
    for (const i of rootItemsForTax as any[]) {
        const k = itemKey(i);
        const a = num(i.original_qty ?? i.qty) * num(i.rate);
        const cur = budTaxAgg.get(k) || { amt: 0, tax: 0 };
        cur.amt += a;
        cur.tax += a * gstFactor(i);
        budTaxAgg.set(k, cur);
    }
    const budgetTaxFactor = (k: string): number => {
        const b = budTaxAgg.get(k);
        if (b && b.amt > 0) return b.tax / b.amt;
        const u = usedMap.get(k);
        const ut = usedTaxMap.get(k);
        if (u && ut && u.amount > 0) return ut / u.amount;
        return 1;
    };

    const lines: any[] = [];
    for (const [k, b] of Array.from(budMap.entries())) {
        const u = usedMap.get(k);
        const bq = num(b.budget_qty), br = num(b.budget_rate), ba = num(b.budget_amount);
        const uq = u?.qty ?? 0, ur = u?.rate ?? 0, ua = u?.amount ?? 0;
        const variance = r2(ua - ba);
        // split overage into "bought more" vs "paid more"
        const qtyEffect = r2((uq - bq) * br);
        const rateEffect = r2((ur - br) * uq);
        lines.push({
            key: k, item: b.item_name, description: b.description, unit: b.unit, vendor: b.vendor_name,
            budgetQty: bq, budgetRate: br, budgetAmount: ba,
            budgetAmountWithTax: r2(ba * budgetTaxFactor(k)),
            usedAmountWithTax: r2(usedTaxMap.get(k) || 0),
            usedQty: uq, usedRate: u ? r2(ur) : 0, usedAmount: ua,
            variance, qtyEffect: u ? qtyEffect : 0, rateEffect: u ? rateEffect : 0,
            utilisationPct: ba > 0 ? r2((ua / ba) * 100) : null,
            status: !u ? "not_ordered" : variance > 0.5 ? "over" : variance < -0.5 ? "under" : "on_budget",
        });
    }
    for (const [k, u] of Array.from(usedMap.entries())) {
        if (budMap.has(k)) continue;
        lines.push({
            key: k, item: u.item, description: u.description, unit: u.unit, vendor: u.vendor,
            budgetQty: 0, budgetRate: 0, budgetAmount: 0,
            budgetAmountWithTax: 0,
            usedAmountWithTax: r2(usedTaxMap.get(k) || 0),
            usedQty: u.qty, usedRate: r2(u.rate), usedAmount: u.amount,
            variance: u.amount, qtyEffect: u.amount, rateEffect: 0, utilisationPct: null, status: "unbudgeted",
        });
    }
    lines.sort((a, b) => b.variance - a.variance);

    const totalBudget = r2(lines.reduce((s, l) => s + l.budgetAmount, 0));
    const committed = r2(lines.reduce((s, l) => s + l.usedAmount, 0));
    const overageLines = lines.filter((l) => l.variance > 0.5);
    const overage = r2(overageLines.reduce((s, l) => s + l.variance, 0));
    const savings = r2(lines.filter((l) => l.variance < -0.5 && l.status !== "not_ordered").reduce((s, l) => s - l.variance, 0));

    // per-PO breakdown
    const perPo = livePos.map((p) => {
        const its = liveItems.filter((i: any) => String(i.po_id) === String(p.id));
        return {
            id: p.id, poNumber: p.po_number, vendor: p.vendor_name_x, status: p.status,
            isDirect: directIds.has(String(p.id)),
            directReason: directIds.has(String(p.id)) ? (p.direct_po_reason ?? null) : null,
            directBudgetStatus: directIds.has(String(p.id)) ? (p.direct_po_budget_status ?? null) : null,
            amount: r2(its.reduce((s: number, i: any) => s + num(i.amount), 0)), itemCount: its.length,
            amountWithTax: r2(its.reduce((s: number, i: any) => s + num(i.amount) * gstFactor(i), 0)),
        };
    });
    const deferredAmount = r2(defItems.reduce((s: number, i: any) => s + num(i.amount), 0));

    // Direct / manual POs are counted in the figures above; report how much of that they are.
    const directPos = perPo.filter((p: any) => p.isDirect);
    const directPoAmount = r2(directPos.reduce((s: number, p: any) => s + p.amount, 0));
    const directPoCount = directPos.length;

    return {
        projectId, versionId,
        versionNumber: budget.snapshot.version_number,
        snapshot: {
            generation: budget.snapshot.generation,
            source: budget.snapshot.source,
            createdAt: budget.snapshot.created_at,
            createdBy: budget.snapshot.created_by_name,
        },
        summary: {
            totalBudget, committed,
            totalBudgetWithTax: r2(lines.reduce((s, l) => s + (l.budgetAmountWithTax || 0), 0)),
            committedWithTax: r2(lines.reduce((s, l) => s + (l.usedAmountWithTax || 0), 0)),
            remaining: r2(totalBudget - committed),
            utilisationPct: totalBudget > 0 ? r2((committed / totalBudget) * 100) : null,
            overage, savings,
            overBudget: committed > totalBudget + 0.5,
            overageLineCount: overageLines.length,
            qtyOverage: r2(overageLines.reduce((s, l) => s + Math.max(0, l.qtyEffect), 0)),
            rateOverage: r2(overageLines.reduce((s, l) => s + Math.max(0, l.rateEffect), 0)),
            deferredAmount,
            // Direct POs ARE counted in the budget above; these figures show their share of it.
            directPoAmount,
            directPoCount,
        },
        lines,
        pos: perPo.sort((a, b) => b.amount - a.amount),
    };
}

// ------------------------------------------------- direct PO budget check
export type DirectPoItemStatus = "not_in_budget" | "exceeds_budget" | "within_budget";
export interface DirectPoItemCheck {
    key: string;
    item: string;
    status: DirectPoItemStatus;
    requestedQty: number;
    budgetQty: number;
    usedQty: number;
    remainingQty: number;
    requestedAmount: number;
    budgetAmount: number;
    usedAmount: number;
    remainingAmount: number;
}
export interface DirectPoCheck {
    hasBudget: boolean;
    versionId: string | null;
    versionNumber: string | null;
    items: DirectPoItemCheck[];
    /** (a reason is required for every direct PO)
     *  within_budget  : at least one item is already covered by the generated POs -> direct PO not allowed
     *  over_budget    : every flagged item is over what the generated POs allow     -> allowed, reason required
     *  not_in_budget  : none of the items are in the project's generated POs         -> allowed
     *  no_budget      : the project has no generated POs at all                      -> allowed */
    overall: "within_budget" | "over_budget" | "not_in_budget" | "no_budget";
    reasonRequired: boolean;
}

/**
 * Compares the lines of a (proposed) direct PO with the project's active BOQ budget
 * (the latest version that has generated POs - the one the Budget dialog opens on).
 * Pass `excludePoId` when editing so the PO's own saved lines are not counted twice.
 */
export async function checkDirectPoAgainstBudget(
    projectId: string,
    rawItems: Array<{ materialId?: any; item?: any; description?: any; qty?: any; rate?: any; discountPercent?: any }>,
    excludePoId?: string | null
): Promise<DirectPoCheck> {
    const rows = (rawItems || []).map((i) => {
        const qty = num(i.qty);
        const rate = num(i.rate);
        const disc = num(i.discountPercent);
        return {
            material_id: i.materialId ?? null,
            item: String(i.item ?? ""),
            description: i.description ?? null,
            qty,
            amount: r2(qty * rate * (1 - disc / 100)),
        };
    });

    const empty = (hasBudget: boolean): DirectPoCheck => ({
        hasBudget, versionId: null, versionNumber: null, items: [],
        overall: hasBudget ? "not_in_budget" : "no_budget", reasonRequired: true,
    });

    await ensurePoBudgetTables();
    const ver = await query(
        `SELECT po.version_id::text AS version_id, MAX(po.version_number::text) AS version_number
           FROM purchase_orders po
          WHERE po.project_id::text = $1 AND po.version_id IS NOT NULL AND po.version_id::text <> ''
          GROUP BY po.version_id::text
          ORDER BY MAX(po.created_at) DESC LIMIT 1`,
        [projectId]
    );

    // Aggregate the proposed lines the same way the budget does (one line per material key).
    const wanted = new Map<string, { key: string; item: string; qty: number; amount: number }>();
    for (const r of rows) {
        const key = itemKey(r);
        const cur = wanted.get(key);
        if (cur) { cur.qty += r.qty; cur.amount = r2(cur.amount + r.amount); }
        else wanted.set(key, { key, item: r.item, qty: r.qty, amount: r.amount });
    }

    if (ver.rows.length === 0) {
        const base = empty(false);
        base.items = Array.from(wanted.values()).map((w) => ({
            key: w.key, item: w.item, status: "not_in_budget" as const,
            requestedQty: w.qty, budgetQty: 0, usedQty: 0, remainingQty: 0,
            requestedAmount: w.amount, budgetAmount: 0, usedAmount: 0, remainingAmount: 0,
        }));
        base.reasonRequired = base.items.length > 0;
        return base;
    }

    const versionId = String(ver.rows[0].version_id);
    const report = await buildBudgetReport(projectId, versionId, { excludePoId: excludePoId || undefined });
    if (!report) return empty(false);

    const byKey = new Map<string, any>(report.lines.map((l: any) => [l.key, l]));
    // Fallback for free-typed direct lines that carry no material id: match on the item name alone.
    const byName = new Map<string, any>();
    for (const l of report.lines as any[]) {
        if (l.budgetQty > 0 && !byName.has(norm(l.item))) byName.set(norm(l.item), l);
    }

    const items: DirectPoItemCheck[] = [];
    for (const w of Array.from(wanted.values())) {
        const line = byKey.get(w.key) ?? byName.get(norm(w.item));
        const inBudget = !!line && num(line.budgetQty) > 0;
        if (!inBudget) {
            items.push({
                key: w.key, item: w.item, status: "not_in_budget",
                requestedQty: w.qty, budgetQty: 0, usedQty: line ? num(line.usedQty) : 0, remainingQty: 0,
                requestedAmount: w.amount, budgetAmount: 0, usedAmount: line ? num(line.usedAmount) : 0, remainingAmount: 0,
            });
            continue;
        }
        const remainingQty = r2(num(line.budgetQty) - num(line.usedQty));
        const remainingAmount = r2(num(line.budgetAmount) - num(line.usedAmount));
        const exceedsQty = w.qty > Math.max(0, remainingQty) + 0.0005;
        const exceedsAmt = w.amount > Math.max(0, remainingAmount) + 0.5;
        items.push({
            key: w.key, item: w.item, status: exceedsQty || exceedsAmt ? "exceeds_budget" : "within_budget",
            requestedQty: w.qty, budgetQty: num(line.budgetQty), usedQty: num(line.usedQty), remainingQty,
            requestedAmount: w.amount, budgetAmount: num(line.budgetAmount), usedAmount: num(line.usedAmount), remainingAmount,
        });
    }

    const anyWithin = items.some((i) => i.status === "within_budget");
    const anyOver = items.some((i) => i.status === "exceeds_budget");
    const overall: DirectPoCheck["overall"] = anyWithin ? "within_budget" : anyOver ? "over_budget" : "not_in_budget";
    return {
        hasBudget: true,
        versionId,
        versionNumber: report.versionNumber != null ? String(report.versionNumber) : null,
        items,
        overall,
        // Every direct PO must say why it was raised outside the generated POs.
        reasonRequired: items.length > 0,
    };
}

// --------------------------------------------------------- middleware
const PO_PATH = /^\/api\/(?:zoho-books\/)?(?:manual-)?purchase-orders\/([0-9a-fA-F-]{36})(\/[^?]*)?$/;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function routeLabel(method: string, sub: string): string {
    const s = (sub || "").replace(/^\//, "");
    if (method === "DELETE" && !s) return "delete";
    if (!s) return "edit";
    return s;
}

export function poActivityMiddleware(req: Request, res: Response, next: NextFunction) {
    try {
        if (!MUTATING.has(req.method)) return next();
        const path = req.originalUrl.split("?")[0];
        const isGenerate = req.method === "POST" && path === "/api/purchase-orders/generate";
        const isCreate = req.method === "POST" && (path === "/api/manual-purchase-orders" || path === "/api/purchase-orders/merge-items");
        const m = PO_PATH.exec(path);
        if (!isGenerate && !isCreate && !m) return next();

        const poId = m ? m[1] : null;
        const sub = m ? m[2] || "" : "";
        // Pure read-ish helpers that don't change anything
        if (/\/(preview|check|search)/.test(sub)) return next();

        // capture the response body (observe only; behaviour unchanged)
        let body: any = undefined;
        const origJson = res.json.bind(res);
        (res as any).json = (b: any) => {
            body = b;
            return origJson(b);
        };

        let beforePromise: Promise<PoSnap | null> = Promise.resolve(null);
        if (poId) {
            beforePromise = loadPo(poId).catch((e) => {
                console.warn("[po-activity] could not read PO before change:", e?.message || e);
                return null;
            });
        }

        // Wait for the "before" snapshot so the handler cannot change the PO first.
        beforePromise.then(() => next());

        res.on("finish", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) return;
            (async () => {
                await ensurePoBudgetTables();
                const actor = await actorOf((req as any).user);
                const ctx = { actor, method: req.method, route: path };
                const reasons: Record<string, string> | undefined = req.body?.changeReasons;
                const fallbackReason: string | undefined = (req.body?.reason || req.body?.merge_reason || "")?.toString().trim() || undefined;

                if (isGenerate) {
                    const projectId = String(req.body?.projectId || "");
                    const versionId = String(req.body?.versionId || "");
                    if (!projectId || !versionId) return;
                    const snap = await recordBudgetSnapshotFromGeneratedPos(projectId, versionId, req.body?.versionNumber != null ? String(req.body.versionNumber) : null, actor);
                    const orders: any[] = Array.isArray(body?.orders) ? body.orders : [];
                    const pj = await query(`SELECT name FROM boq_projects WHERE id::text = $1`, [projectId]).catch(() => ({ rows: [] as any[] }));
                    for (const o of orders) {
                        const created = await loadPo(String(o.id)).catch(() => null);
                        await writeActivity(
                            created
                                ? { ...created.header, project_name: created.header.project_name || pj.rows[0]?.name }
                                : { id: o.id, po_number: o.poNumber, project_id: projectId, project_name: pj.rows[0]?.name, version_id: versionId },
                            [{ action: "po_generated", amountImpact: num(o.totalAmount), summary: `PO generated from BOQ version${req.body?.versionNumber ? " V" + req.body.versionNumber : ""} (₹${r2(num(o.totalAmount))})` }],
                            ctx
                        );
                    }
                    if (snap) {
                        await writeActivity(
                            { project_id: projectId, project_name: pj.rows[0]?.name, version_id: versionId },
                            [{ action: "budget_set", amountImpact: snap.total, summary: `Budget set to ₹${snap.total} for version${req.body?.versionNumber ? " V" + req.body.versionNumber : ""} (generation #${snap.generation})` }],
                            ctx
                        );
                    }
                    return;
                }

                if (isCreate) {
                    const newId = body?.purchaseOrder?.id;
                    if (!newId) return;
                    const created = await loadPo(String(newId));
                    if (!created) return;
                    const merged = path.endsWith("merge-items");
                    await writeActivity(
                        created.header,
                        [{
                            action: merged ? "po_merged" : "po_created", amountImpact: num(created.header.total), reason: fallbackReason || null,
                            summary: `${merged ? "PO created by merging items" : "Direct PO created"} with ${created.items.length} item(s), total ₹${r2(num(created.header.total))}`
                        }],
                        ctx
                    );
                    // Merge also removes items from the source POs: record that against them.
                    if (merged && Array.isArray(req.body?.poIds)) {
                        for (const sid of req.body.poIds) {
                            const s = await loadPo(String(sid));
                            if (s) await writeActivity(s.header, [{ action: "items_merged_out", summary: `Items merged into ${created.header.po_number}`, reason: fallbackReason || null }], ctx);
                        }
                    }
                    return;
                }

                const before = await beforePromise;
                const label = routeLabel(req.method, sub);

                if (req.method === "DELETE") {
                    if (before) {
                        await writeActivity(before.header, [{
                            action: "po_deleted", oldValue: `₹${r2(num(before.header.total))}`, amountImpact: -num(before.header.total),
                            summary: `PO deleted (${before.items.length} item(s), total ₹${r2(num(before.header.total))})`,
                        }], ctx);
                    }
                    return;
                }

                if (label === "revise") {
                    const newId = body?.newPo?.id;
                    const after = newId ? await loadPo(String(newId)) : null;
                    if (before && after) {
                        const diffs = diffPo(before, after, "key", reasons, fallbackReason);
                        const rows: ActivityRow[] = [
                            {
                                action: "po_revised", oldValue: before.header.po_number, newValue: after.header.po_number, reason: fallbackReason || null,
                                amountImpact: r2(num(after.header.total) - num(before.header.total)),
                                summary: `PO revised: ${before.header.po_number} → ${after.header.po_number}`
                            },
                            ...diffs.filter((d) => d.action !== "status_changed" && d.field !== "Total"),
                        ];
                        await writeActivity({ ...after.header, version_id: after.header.version_id ?? before.header.version_id }, rows, ctx);
                    }
                    return;
                }

                if (before) {
                    const after = await loadPo(poId!);
                    if (after) {
                        const rows = diffPo(before, after, "id", reasons, fallbackReason);
                        const isZoho = /\/zoho-books\//.test(path);
                        if (isZoho) {
                            // Zoho syncs still show who triggered them
                            rows.unshift({ action: "zoho_sync", summary: `Zoho Books action: ${label.replace(/[-_]/g, " ")}` });
                        } else if (rows.length === 0) {
                            rows.push({ action: "po_action", summary: `${label.replace(/[-_]/g, " ")} (no field changes detected)` });
                        }
                        await writeActivity(after.header, rows, ctx);
                    }
                }
            })().catch((e) => console.error("[po-activity] failed to record activity:", e?.message || e));
        });
    } catch (e: any) {
        console.error("[po-activity] middleware error (request continues):", e?.message || e);
        return next();
    }
}

// -------------------------------------------------------------- routes
export async function registerPoBudgetTrackerRoutes(app: Express) {
    try {
        await ensurePoBudgetTables();
    } catch (e: any) {
        console.error("[po-budget] could not create tables:", e?.message || e);
    }

    // Versions of a project that have POs (to pick which budget to view).
    app.get("/api/po-budget/versions", authMiddleware, async (req: Request, res: Response) => {
        try {
            const projectId = String(req.query.projectId || "");
            if (!projectId) return res.status(400).json({ message: "projectId is required." });
            const r = await query(
                `SELECT po.version_id::text AS version_id, MAX(po.version_number::text) AS version_number,
                        COUNT(*) AS po_count, MAX(po.created_at) AS last_po_at
                   FROM purchase_orders po
                  WHERE po.project_id::text = $1 AND po.version_id IS NOT NULL AND po.version_id::text <> ''
                  GROUP BY po.version_id::text
                  ORDER BY MAX(po.created_at) DESC`,
                [projectId]
            );
            res.json({ versions: r.rows });
        } catch (err: any) {
            console.error("GET /api/po-budget/versions error:", err?.message || err);
            res.status(500).json({ message: "Failed to load versions." });
        }
    });

    // Budget vs utilisation for one project version.
    app.get("/api/po-budget", authMiddleware, async (req: Request, res: Response) => {
        try {
            const projectId = String(req.query.projectId || "");
            const versionId = String(req.query.versionId || "");
            if (!projectId || !versionId) return res.status(400).json({ message: "projectId and versionId are required." });
            const report = await buildBudgetReport(projectId, versionId);
            if (!report) return res.json({ report: null });
            res.json({ report });
        } catch (err: any) {
            console.error("GET /api/po-budget error:", err?.message || err);
            res.status(500).json({ message: "Failed to load PO budget." });
        }
    });

    // Who added / edited what.
    app.get("/api/po-activity", authMiddleware, async (req: Request, res: Response) => {
        try {
            await ensurePoBudgetTables();
            const projectId = String(req.query.projectId || "");
            const poId = String(req.query.poId || "");
            const versionId = String(req.query.versionId || "");
            const actor = String(req.query.actor || "");
            const action = String(req.query.action || "");
            if (!projectId && !poId) return res.status(400).json({ message: "projectId or poId is required." });
            const where: string[] = [];
            const params: any[] = [];
            const add = (sql: string, v: any) => { params.push(v); where.push(sql.replace("?", "$" + params.length)); };
            if (projectId) add("project_id = ?", projectId);
            if (poId) add("po_id = ?", poId);
            if (versionId) add("(version_id = ? OR version_id IS NULL)", versionId);
            if (actor) add("actor_name ILIKE ?", `%${actor}%`);
            if (action) add("action = ?", action);
            const limit = Math.min(Math.max(parseInt(String(req.query.limit || "500"), 10) || 500, 1), 2000);
            const r = await query(
                `SELECT * FROM po_activity_log WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${limit}`,
                params
            );
            res.json({ activity: r.rows });
        } catch (err: any) {
            console.error("GET /api/po-activity error:", err?.message || err);
            res.status(500).json({ message: "Failed to load PO activity." });
        }
    });

    console.log("[po-budget] routes registered");
}