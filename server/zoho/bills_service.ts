/**
 * =====================================================================
 * ZOHO BOOKS BILLS  ->  BUILDESTIMATE  (core service, additive & read-only)
 * ---------------------------------------------------------------------
 * Pulls vendor Bills from Zoho Books (READ ONLY - this module never creates,
 * edits, voids or deletes anything in Zoho Books), stores them in NEW tables
 * and links them to the existing Purchase Orders.
 *
 * It deliberately has NO imports from the DB client / Zoho client: everything
 * it needs (SQL runner, transaction runner, Zoho GET) is injected via
 * `BillsDeps`, which keeps the logic testable and guarantees this file cannot
 * touch existing tables other than by the SELECTs written below.
 *
 * New tables (all CREATE ... IF NOT EXISTS):
 *   zoho_bills                 one row per Zoho bill (unique zoho_bill_id)
 *   zoho_bill_items            bill line items (ids kept for PO-line matching)
 *   zoho_bill_allocations      how each bill's amount is split across
 *                              (PO, project). SUM per bill == bill total, so
 *                              reports can never double count a bill.
 *   zoho_po_cache              Zoho PO line ids/number, fetched once per PO
 *   zoho_bill_project_map      EXPLICIT mapping (Zoho project -> BOQ project,
 *                              or one bill -> BOQ project). Never guessed.
 *   zoho_bill_skip             tiny memo (id + change signature + PO/project ids) of bills
 *                              that were checked and are NOT linked to BuildEstimate, so
 *                              they are neither stored nor re-fetched on the next sync.
 * Existing tables read: purchase_orders, purchase_order_items, materials,
 *   boq_projects, zoho_settings (+ one row per sync state key).
 * =====================================================================
 */

export type QResult = { rows: any[] };
export type Q = (sql: string, params?: any[]) => Promise<QResult>;

export interface BillsDeps {
    /** Run a SQL statement. */
    q: Q;
    /** Run `fn` inside ONE transaction (BEGIN/COMMIT/ROLLBACK). */
    tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
    /** Zoho Books GET (path like "/bills?page=1"). Org id/domain/token are added by the caller. */
    zoho: (path: string) => Promise<{ ok: boolean; status: number; data: any }>;
    sleep?: (ms: number) => Promise<void>;
    /** Minimum gap between Zoho calls (Zoho allows ~100 calls / minute / org). */
    minIntervalMs?: number;
    log?: (msg: string, extra?: any) => void;
}

// Statuses whose amount is a real liability. Zoho Books bill statuses are
// draft | open | overdue | partially_paid | paid | void. Draft (not yet
// recorded), void and anything unknown (e.g. pending approval) do NOT count.
export const COUNTED_BILL_STATUSES = new Set(["open", "overdue", "partially_paid", "paid"]);
// PO statuses that represent a real commitment (a 'revised' PO is superseded
// by its revision, 'draft' / 'pending_approval' / 'rejected' are not committed).
export const COMMITTED_PO_STATUSES = ["approved", "ordered", "delivered"];

const num = (v: any): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const str = (v: any): string | null => (v === undefined || v === null || v === "" ? null : String(v));
const dateOnly = (v: any): string | null => {
    const s = str(v);
    return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

export class BillsError extends Error {
    code: string;
    constructor(code: string, message?: string) {
        super(message || code);
        this.code = code;
    }
}

export function describeBillsError(err: any): string {
    const extra = err?.code && err?.message && err.message !== err.code && String(err.code).startsWith("ZOHO_") ? ` (Zoho replied: ${err.message})` : "";
    return baseBillsMessage(err) + extra;
}

function baseBillsMessage(err: any): string {
    switch (err?.code || err?.message) {
        case "ZOHO_NOT_CONFIGURED":
        case "ZOHO_NOT_CONNECTED":
        case "ZOHO_AUTH_FAILED":
            return "Zoho Books authentication failed. Please contact the administrator.";
        case "ZOHO_SCOPE_MISSING":
            return "The Zoho Books connection does not have permission to read Bills. Ask the administrator to re-authorize Zoho with the ZohoBooks.bills.READ scope (ZohoBooks.fullaccess.all also works).";
        case "ZOHO_RATE_LIMITED":
            return "Zoho Books rate limit reached. Please try the sync again in a few minutes.";
        case "ZOHO_UNAVAILABLE":
            return "Zoho Books is temporarily unavailable. Please try again shortly.";
        default:
            return err?.message || "Zoho Books bills sync failed.";
    }
}

// --------------------------------------------------------------------- schema
let schemaDone: WeakSet<object> = new WeakSet();

export async function ensureBillsSchema(deps: BillsDeps): Promise<void> {
    if (schemaDone.has(deps.q)) return;
    const q = deps.q;
    await q(`CREATE TABLE IF NOT EXISTS zoho_settings (
        key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_bills (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        zoho_bill_id TEXT NOT NULL UNIQUE,
        bill_number TEXT,
        reference_number TEXT,
        zoho_vendor_id TEXT,
        vendor_name TEXT,
        bill_date DATE,
        due_date DATE,
        status TEXT,
        currency_code TEXT,
        sub_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        tax_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        total NUMERIC(15,2) NOT NULL DEFAULT 0,
        paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        balance NUMERIC(15,2) NOT NULL DEFAULT 0,
        counts_as_billed BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_in_zoho BOOLEAN NOT NULL DEFAULT FALSE,
        zoho_purchaseorder_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        zoho_project_id TEXT,
        zoho_project_name TEXT,
        zoho_change_sig TEXT,
        zoho_last_modified TEXT,
        raw JSONB,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_zoho_bills_status ON zoho_bills(status)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_zoho_bills_date ON zoho_bills(bill_date)`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_bill_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        bill_id UUID NOT NULL REFERENCES zoho_bills(id) ON DELETE CASCADE,
        line_key TEXT NOT NULL,
        zoho_line_item_id TEXT,
        zoho_po_item_id TEXT,
        zoho_item_id TEXT,
        zoho_po_id TEXT,
        po_item_id UUID,
        name TEXT,
        description TEXT,
        quantity NUMERIC(15,3) NOT NULL DEFAULT 0,
        rate NUMERIC(15,2) NOT NULL DEFAULT 0,
        item_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        tax_percentage NUMERIC(7,2),
        zoho_project_id TEXT,
        UNIQUE (bill_id, line_key)
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_zoho_bill_items_po_item ON zoho_bill_items(po_item_id)`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_bill_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        bill_id UUID NOT NULL REFERENCES zoho_bills(id) ON DELETE CASCADE,
        zoho_po_id TEXT,
        po_id UUID,
        project_id VARCHAR(100),
        project_source TEXT,
        amount_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        amount_tax NUMERIC(15,2) NOT NULL DEFAULT 0,
        amount_paid NUMERIC(15,2) NOT NULL DEFAULT 0,
        amount_outstanding NUMERIC(15,2) NOT NULL DEFAULT 0
    )`);
    // One row per (bill, PO, project): repeated syncs can never create duplicates.
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_zoho_bill_alloc
        ON zoho_bill_allocations (bill_id, COALESCE(zoho_po_id, ''), COALESCE(project_id, ''))`);
    await q(`CREATE INDEX IF NOT EXISTS idx_zoho_bill_alloc_project ON zoho_bill_allocations(project_id)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_zoho_bill_alloc_po ON zoho_bill_allocations(po_id)`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_po_cache (
        zoho_po_id TEXT PRIMARY KEY,
        zoho_po_number TEXT,
        status TEXT,
        lines JSONB NOT NULL DEFAULT '[]'::jsonb,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_bill_project_map (
        map_type TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        project_id VARCHAR(100) NOT NULL,
        label TEXT,
        mapped_by TEXT,
        mapped_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (map_type, ref_id),
        CHECK (map_type IN ('zoho_project', 'bill'))
    )`);
    await q(`CREATE TABLE IF NOT EXISTS zoho_bill_skip (
        zoho_bill_id TEXT PRIMARY KEY,
        bill_date DATE,
        change_sig TEXT,
        po_ids TEXT[] NOT NULL DEFAULT '{}',
        project_ids TEXT[] NOT NULL DEFAULT '{}',
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    schemaDone.add(deps.q);
}

async function getSetting(q: Q, key: string): Promise<string | null> {
    const r = await q(`SELECT value FROM zoho_settings WHERE key = $1`, [key]);
    return r.rows[0]?.value ?? null;
}
async function setSetting(q: Q, key: string, value: string) {
    await q(
        `INSERT INTO zoho_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, value]
    );
}

// ------------------------------------------------------------- Zoho GET (safe)
type Pacer = { last: number; calls: number; shouldCancel?: () => boolean };

async function zget(deps: BillsDeps, pacer: Pacer, path: string): Promise<any> {
    const sleep = deps.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const gap = deps.minIntervalMs ?? 700; // ~85 calls/min, under Zoho's 100/min/org limit
    const MAX_ATTEMPTS = 5;
    let attempt = 0;
    for (; ;) {
        if (pacer.shouldCancel?.()) throw new BillsError("CANCELLED", "Sync stopped");
        const wait = pacer.last + gap - Date.now();
        if (wait > 0) await sleep(wait);
        pacer.last = Date.now();
        pacer.calls++;
        let r: { ok: boolean; status: number; data: any };
        try {
            r = await deps.zoho(path);
        } catch (e: any) {
            const m = String(e?.message || "");
            if (["ZOHO_NOT_CONFIGURED", "ZOHO_NOT_CONNECTED", "ZOHO_AUTH_FAILED"].includes(m)) {
                throw new BillsError(m);
            }
            if (++attempt >= MAX_ATTEMPTS) throw new BillsError("ZOHO_UNAVAILABLE", m);
            await sleep(Math.min(30000, 1000 * 2 ** attempt));
            continue;
        }
        if (r.ok) return r.data;
        const zcode = Number(r.data?.code);
        // Zoho: HTTP 429, or code 44/45 ("API call limit exceeded") on a 400.
        if (r.status === 429 || zcode === 44 || zcode === 45) {
            if (++attempt >= MAX_ATTEMPTS) throw new BillsError("ZOHO_RATE_LIMITED");
            await sleep(Math.min(60000, 5000 * 2 ** (attempt - 1)));
            continue;
        }
        if (r.status >= 500) {
            if (++attempt >= MAX_ATTEMPTS) throw new BillsError("ZOHO_UNAVAILABLE", `HTTP ${r.status}`);
            await sleep(Math.min(30000, 1000 * 2 ** attempt));
            continue;
        }
        if (r.status === 401 || r.status === 403) {
            // code 57 = "You are not authorized to perform this operation" (missing scope/permission).
            // Keep Zoho's own (non-secret) reply so the admin can see the real reason.
            const detail = `HTTP ${r.status}, Zoho code ${Number.isFinite(zcode) ? zcode : "n/a"}: ${String(r.data?.message || "no message").slice(0, 200)} [${path.split("?")[0]}]`;
            deps.log?.(`[zoho-bills] Zoho refused request: ${detail}`);
            if (zcode === 57 || r.status === 403) throw new BillsError("ZOHO_SCOPE_MISSING", detail);
            throw new BillsError("ZOHO_AUTH_FAILED", detail);
        }
        if (r.status === 404) throw new BillsError("ZOHO_NOT_FOUND", r.data?.message);
        throw new BillsError("ZOHO_ERROR", r.data?.message || `Zoho returned HTTP ${r.status}`);
    }
}

// -------------------------------------------------------------- parsing
export interface ParsedLine {
    lineKey: string;
    zohoLineItemId: string | null;
    zohoPoItemId: string | null;
    zohoItemId: string | null;
    name: string | null;
    description: string | null;
    quantity: number;
    rate: number;
    itemTotal: number;
    taxPercentage: number | null;
    zohoProjectId: string | null;
}
export interface ParsedBill {
    zohoBillId: string;
    billNumber: string | null;
    referenceNumber: string | null;
    zohoVendorId: string | null;
    vendorName: string | null;
    billDate: string | null;
    dueDate: string | null;
    status: string;
    currencyCode: string | null;
    subTotal: number;
    taxTotal: number;
    total: number;
    paid: number;
    balance: number;
    isInclusiveTax: boolean;
    zohoPoIds: string[];
    zohoProjectId: string | null;
    zohoProjectName: string | null;
    lastModified: string | null;
    lines: ParsedLine[];
}

export function parseBill(detail: any): ParsedBill {
    const status = String(detail?.status || "").toLowerCase();
    const total = num(detail?.total);
    const balance = num(detail?.balance);
    let paid = detail?.payment_made !== undefined && detail?.payment_made !== null
        ? num(detail.payment_made)
        : Math.max(total - balance, 0);
    if (status === "void") paid = 0;
    const subTotal = detail?.sub_total !== undefined ? num(detail.sub_total) : total;
    let taxTotal: number;
    if (detail?.tax_total !== undefined && detail?.tax_total !== null) taxTotal = num(detail.tax_total);
    else if (Array.isArray(detail?.taxes)) taxTotal = detail.taxes.reduce((s: number, t: any) => s + num(t?.tax_amount), 0);
    else taxTotal = 0;

    const poIds = new Set<string>();
    for (const id of Array.isArray(detail?.purchaseorder_ids) ? detail.purchaseorder_ids : []) if (id) poIds.add(String(id));
    if (detail?.purchaseorder_id) poIds.add(String(detail.purchaseorder_id));

    const rawLines: any[] = Array.isArray(detail?.line_items) ? detail.line_items : [];
    const lines: ParsedLine[] = rawLines.map((li, idx) => ({
        lineKey: str(li?.line_item_id) || `idx:${idx}`,
        zohoLineItemId: str(li?.line_item_id),
        zohoPoItemId: str(li?.purchaseorder_item_id),
        zohoItemId: str(li?.item_id),
        name: str(li?.name),
        description: str(li?.description),
        quantity: num(li?.quantity),
        rate: num(li?.rate),
        itemTotal: num(li?.item_total !== undefined ? li.item_total : num(li?.quantity) * num(li?.rate)),
        taxPercentage: li?.tax_percentage !== undefined && li?.tax_percentage !== null ? num(li.tax_percentage) : null,
        zohoProjectId: str(li?.project_id),
    }));

    return {
        zohoBillId: String(detail?.bill_id),
        billNumber: str(detail?.bill_number),
        referenceNumber: str(detail?.reference_number),
        zohoVendorId: str(detail?.vendor_id),
        vendorName: str(detail?.vendor_name),
        billDate: dateOnly(detail?.date),
        dueDate: dateOnly(detail?.due_date),
        status,
        currencyCode: str(detail?.currency_code),
        subTotal,
        taxTotal,
        total,
        paid,
        balance,
        isInclusiveTax: Boolean(detail?.is_inclusive_tax),
        zohoPoIds: [...poIds],
        zohoProjectId: str(detail?.project_id),
        zohoProjectName: str(detail?.project_name),
        lastModified: str(detail?.last_modified_time),
        lines,
    };
}

export function changeSignature(h: any): string {
    // last_modified_time alone is not enough: recording a payment changes balance/status.
    return [h?.last_modified_time || "", String(h?.status || "").toLowerCase(), num(h?.total), num(h?.balance)].join("|");
}

// ------------------------------------------------------------ allocation (pure)
export interface AllocationInput {
    bill: ParsedBill;
    counts: boolean;
    /** line.zohoPoItemId -> zoho PO id (from zoho_po_cache) */
    poOfLineItem: Map<string, string>;
    /** zoho PO id -> local PO */
    localPoByZohoId: Map<string, { id: string; project_id: string | null }>;
    /** explicit mappings */
    billOverride: string | null; // BOQ project id
    zohoProjectMap: Map<string, string>; // zoho project id -> BOQ project id
}
export interface AllocationRow {
    zohoPoId: string | null;
    poId: string | null;
    projectId: string | null;
    projectSource: string | null;
    total: number;
    tax: number;
    paid: number;
    outstanding: number;
}

/**
 * Splits ONE bill into (PO, project) buckets. The bucket amounts always sum to
 * exactly the bill's total/tax/paid/outstanding (rounding remainder goes to the
 * largest bucket) so a bill can never be counted twice or partially lost.
 */
export function computeAllocations(inp: AllocationInput): AllocationRow[] {
    const { bill } = inp;
    const lineWeights = bill.lines.map((l) => {
        const pct = l.taxPercentage ?? 0;
        const gross = bill.isInclusiveTax ? l.itemTotal : l.itemTotal * (1 + pct / 100);
        return Math.max(gross, 0);
    });
    const weightSum = lineWeights.reduce((s, w) => s + w, 0);

    type Bucket = { zohoPoId: string | null; poId: string | null; projectId: string | null; projectSource: string | null; weight: number };
    const buckets = new Map<string, Bucket>();

    const resolveLine = (line: ParsedLine | null): Omit<Bucket, "weight"> => {
        let zohoPoId: string | null = null;
        if (line?.zohoPoItemId && inp.poOfLineItem.has(line.zohoPoItemId)) zohoPoId = inp.poOfLineItem.get(line.zohoPoItemId)!;
        else if (bill.zohoPoIds.length === 1) zohoPoId = bill.zohoPoIds[0];
        const localPo = zohoPoId ? inp.localPoByZohoId.get(zohoPoId) || null : null;
        let projectId: string | null = null;
        let projectSource: string | null = null;
        if (localPo?.project_id) {
            projectId = localPo.project_id;
            projectSource = "po";
        } else if (inp.billOverride) {
            projectId = inp.billOverride;
            projectSource = "bill_override";
        } else {
            const zp = line?.zohoProjectId || bill.zohoProjectId;
            const mapped = zp ? inp.zohoProjectMap.get(zp) : null;
            if (mapped) {
                projectId = mapped;
                projectSource = "zoho_project_map";
            }
        }
        return { zohoPoId, poId: localPo?.id || null, projectId, projectSource };
    };

    const add = (r: Omit<Bucket, "weight">, w: number) => {
        const key = `${r.zohoPoId || ""}||${r.projectId || ""}`;
        const b = buckets.get(key);
        if (b) b.weight += w;
        else buckets.set(key, { ...r, weight: w });
    };

    if (bill.lines.length === 0 || weightSum <= 0) {
        add(resolveLine(null), 1);
    } else {
        bill.lines.forEach((l, i) => add(resolveLine(l), lineWeights[i]));
    }

    const list = [...buckets.values()];
    const wSum = list.reduce((s, b) => s + b.weight, 0) || 1;
    const split = (amount: number): number[] => {
        const parts = list.map((b) => round2((amount * b.weight) / wSum));
        const diff = round2(amount - parts.reduce((s, p) => s + p, 0));
        if (diff !== 0) {
            let big = 0;
            list.forEach((b, i) => { if (b.weight > list[big].weight) big = i; });
            parts[big] = round2(parts[big] + diff);
        }
        return parts;
    };
    const tTotal = split(bill.total);
    const tTax = split(bill.taxTotal);
    const tPaid = split(bill.paid);
    const tOut = split(inp.counts ? bill.balance : 0);
    return list.map((b, i) => ({
        zohoPoId: b.zohoPoId,
        poId: b.poId,
        projectId: b.projectId,
        projectSource: b.projectSource,
        total: tTotal[i],
        tax: tTax[i],
        paid: tPaid[i],
        outstanding: tOut[i],
    }));
}

// ------------------------------------------------------------ persistence
async function loadMappings(q: Q) {
    const r = await q(`SELECT map_type, ref_id, project_id FROM zoho_bill_project_map`);
    const billOverrides = new Map<string, string>();
    const zohoProjectMap = new Map<string, string>();
    for (const row of r.rows) {
        (row.map_type === "bill" ? billOverrides : zohoProjectMap).set(String(row.ref_id), String(row.project_id));
    }
    return { billOverrides, zohoProjectMap };
}

async function loadPoCache(q: Q, zohoPoIds: string[]) {
    const cache = new Map<string, { number: string | null; lines: any[] }>();
    if (!zohoPoIds.length) return cache;
    const r = await q(`SELECT zoho_po_id, zoho_po_number, lines FROM zoho_po_cache WHERE zoho_po_id = ANY($1::text[])`, [zohoPoIds]);
    for (const row of r.rows) {
        const lines = typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines || [];
        cache.set(String(row.zoho_po_id), { number: row.zoho_po_number, lines });
    }
    return cache;
}

async function loadLocalPos(q: Q, zohoPoIds: string[]) {
    const map = new Map<string, { id: string; project_id: string | null; po_number: string }>();
    if (!zohoPoIds.length) return map;
    // A revised PO keeps pointing at the same Zoho PO as its revision: prefer the live one.
    const r = await q(
        `SELECT id, project_id, po_number, zoho_purchase_order_id AS zid
           FROM purchase_orders
          WHERE zoho_purchase_order_id = ANY($1::text[])
          ORDER BY (LOWER(COALESCE(status,'')) = 'revised') ASC, created_at DESC`,
        [zohoPoIds]
    );
    for (const row of r.rows) if (!map.has(String(row.zid))) map.set(String(row.zid), row);
    return map;
}

async function loadLocalPoItems(q: Q, poId: string) {
    const r = await q(
        `SELECT poi.id, COALESCE(NULLIF(poi.zoho_item_id, ''), m.zoho_item_id) AS zid
           FROM purchase_order_items poi
           LEFT JOIN materials m ON m.id::text = poi.material_id::text
          WHERE poi.po_id = $1`,
        [poId]
    );
    return r.rows as { id: string; zid: string | null }[];
}

/** Writes (or rewrites) one bill + its lines + its allocations atomically. No Zoho calls here. */
export async function storeBill(
    deps: BillsDeps,
    detail: any,
    opts: { sig?: string | null; deletedInZoho?: boolean } = {}
): Promise<{ created: boolean; billDbId: string }> {
    const bill = parseBill(detail);
    if (!bill.zohoBillId || bill.zohoBillId === "undefined") throw new BillsError("BAD_BILL", "Zoho bill has no bill_id");
    const deleted = !!opts.deletedInZoho;
    const counts = COUNTED_BILL_STATUSES.has(bill.status) && !deleted;

    const poCache = await loadPoCache(deps.q, bill.zohoPoIds);
    const localPos = await loadLocalPos(deps.q, bill.zohoPoIds);
    const { billOverrides, zohoProjectMap } = await loadMappings(deps.q);

    // zoho PO line id -> zoho PO id
    const poOfLineItem = new Map<string, string>();
    for (const [zid, c] of poCache) for (const l of c.lines) if (l?.line_item_id) poOfLineItem.set(String(l.line_item_id), zid);

    const allocs = computeAllocations({
        bill,
        counts,
        poOfLineItem,
        localPoByZohoId: localPos,
        billOverride: billOverrides.get(bill.zohoBillId) || null,
        zohoProjectMap,
    });

    // Per-line local PO item match (by Zoho item id, only when unambiguous in that PO).
    const poItemCache = new Map<string, { id: string; zid: string | null }[]>();
    const lineMatches = [] as { zohoPoId: string | null; poItemId: string | null }[];
    for (const l of bill.lines) {
        let zohoPoId: string | null = null;
        if (l.zohoPoItemId && poOfLineItem.has(l.zohoPoItemId)) zohoPoId = poOfLineItem.get(l.zohoPoItemId)!;
        else if (bill.zohoPoIds.length === 1) zohoPoId = bill.zohoPoIds[0];
        let poItemId: string | null = null;
        const localPo = zohoPoId ? localPos.get(zohoPoId) : null;
        if (localPo) {
            if (!poItemCache.has(localPo.id)) poItemCache.set(localPo.id, await loadLocalPoItems(deps.q, localPo.id));
            let zItem = l.zohoItemId;
            if (l.zohoPoItemId && poCache.get(zohoPoId!)) {
                const pl = poCache.get(zohoPoId!)!.lines.find((x: any) => String(x?.line_item_id) === l.zohoPoItemId);
                if (pl?.item_id) zItem = String(pl.item_id);
            }
            if (zItem) {
                const hits = poItemCache.get(localPo.id)!.filter((x) => x.zid && String(x.zid) === zItem);
                if (hits.length === 1) poItemId = hits[0].id;
            }
        }
        lineMatches.push({ zohoPoId, poItemId });
    }

    return deps.tx(async (q) => {
        const existing = await q(`SELECT id FROM zoho_bills WHERE zoho_bill_id = $1`, [bill.zohoBillId]);
        const up = await q(
            `INSERT INTO zoho_bills
               (zoho_bill_id, bill_number, reference_number, zoho_vendor_id, vendor_name, bill_date, due_date, status,
                currency_code, sub_total, tax_total, total, paid_amount, balance, counts_as_billed, deleted_in_zoho,
                zoho_purchaseorder_ids, zoho_project_id, zoho_project_name, zoho_change_sig, zoho_last_modified, raw, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21,$22::jsonb,NOW())
             ON CONFLICT (zoho_bill_id) DO UPDATE SET
               bill_number = EXCLUDED.bill_number, reference_number = EXCLUDED.reference_number,
               zoho_vendor_id = EXCLUDED.zoho_vendor_id, vendor_name = EXCLUDED.vendor_name,
               bill_date = EXCLUDED.bill_date, due_date = EXCLUDED.due_date, status = EXCLUDED.status,
               currency_code = EXCLUDED.currency_code, sub_total = EXCLUDED.sub_total, tax_total = EXCLUDED.tax_total,
               total = EXCLUDED.total, paid_amount = EXCLUDED.paid_amount, balance = EXCLUDED.balance,
               counts_as_billed = EXCLUDED.counts_as_billed, deleted_in_zoho = EXCLUDED.deleted_in_zoho,
               zoho_purchaseorder_ids = EXCLUDED.zoho_purchaseorder_ids, zoho_project_id = EXCLUDED.zoho_project_id,
               zoho_project_name = EXCLUDED.zoho_project_name,
               zoho_change_sig = COALESCE(EXCLUDED.zoho_change_sig, zoho_bills.zoho_change_sig),
               zoho_last_modified = EXCLUDED.zoho_last_modified, raw = EXCLUDED.raw, updated_at = NOW()
             RETURNING id`,
            [
                bill.zohoBillId, bill.billNumber, bill.referenceNumber, bill.zohoVendorId, bill.vendorName,
                bill.billDate, bill.dueDate, bill.status, bill.currencyCode,
                bill.subTotal, bill.taxTotal, bill.total, bill.paid, bill.balance, counts, deleted,
                JSON.stringify(bill.zohoPoIds), bill.zohoProjectId, bill.zohoProjectName,
                opts.sig ?? null, bill.lastModified, JSON.stringify(detail),
            ]
        );
        const billDbId = String(up.rows[0].id);

        await q(`DELETE FROM zoho_bill_items WHERE bill_id = $1`, [billDbId]);
        const seen = new Set<string>();
        for (let i = 0; i < bill.lines.length; i++) {
            const l = bill.lines[i];
            let key = l.lineKey;
            if (seen.has(key)) key = `${key}#${i}`;
            seen.add(key);
            await q(
                `INSERT INTO zoho_bill_items
                   (bill_id, line_key, zoho_line_item_id, zoho_po_item_id, zoho_item_id, zoho_po_id, po_item_id,
                    name, description, quantity, rate, item_total, tax_percentage, zoho_project_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                [billDbId, key, l.zohoLineItemId, l.zohoPoItemId, l.zohoItemId, lineMatches[i].zohoPoId,
                    lineMatches[i].poItemId, l.name, l.description, l.quantity, l.rate, l.itemTotal,
                    l.taxPercentage, l.zohoProjectId]
            );
        }

        await q(`DELETE FROM zoho_bill_allocations WHERE bill_id = $1`, [billDbId]);
        for (const a of allocs) {
            await q(
                `INSERT INTO zoho_bill_allocations
                   (bill_id, zoho_po_id, po_id, project_id, project_source, amount_total, amount_tax, amount_paid, amount_outstanding)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [billDbId, a.zohoPoId, a.poId, a.projectId, a.projectSource, a.total, a.tax, a.paid, a.outstanding]
            );
        }
        return { created: existing.rows.length === 0, billDbId };
    });
}

/** Fetches (once) the Zoho PO's number + line ids so bill lines can be matched to PO lines by id. */
async function ensurePoCache(deps: BillsDeps, pacer: Pacer, bill: ParsedBill) {
    if (!bill.zohoPoIds.length) return;
    const cache = await loadPoCache(deps.q, bill.zohoPoIds);
    const wantedLines = new Set(bill.lines.map((l) => l.zohoPoItemId).filter(Boolean) as string[]);
    for (const zid of bill.zohoPoIds) {
        const c = cache.get(zid);
        const known = new Set((c?.lines || []).map((l: any) => String(l?.line_item_id)));
        const missingLine = [...wantedLines].some((w) => !known.has(w));
        // Fetch when the PO is unknown, or a bill references a PO line we have not cached yet
        // (the PO was edited in Zoho after it was cached).
        const needsFetch = !c || missingLine;
        if (!needsFetch) continue;
        try {
            const data = await zget(deps, pacer, `/purchaseorders/${encodeURIComponent(zid)}`);
            const po = data?.purchaseorder || {};
            const lines = (Array.isArray(po.line_items) ? po.line_items : []).map((l: any) => ({
                line_item_id: str(l?.line_item_id),
                item_id: str(l?.item_id),
                name: str(l?.name),
                quantity: num(l?.quantity),
                rate: num(l?.rate),
                item_total: num(l?.item_total),
            }));
            await deps.q(
                `INSERT INTO zoho_po_cache (zoho_po_id, zoho_po_number, status, lines, fetched_at)
                 VALUES ($1,$2,$3,$4::jsonb,NOW())
                 ON CONFLICT (zoho_po_id) DO UPDATE SET zoho_po_number = EXCLUDED.zoho_po_number,
                   status = EXCLUDED.status, lines = EXCLUDED.lines, fetched_at = NOW()`,
                [zid, str(po.purchaseorder_number), str(po.status), JSON.stringify(lines)]
            );
        } catch (e: any) {
            // Auth / scope / rate-limit problems must stop the sync; a PO that cannot be read is non-fatal.
            if (e instanceof BillsError && ["ZOHO_NOT_FOUND", "ZOHO_ERROR"].includes(e.code)) {
                deps.log?.(`[zoho-bills] could not read Zoho PO ${zid}: ${e.message}`);
                continue;
            }
            throw e;
        }
    }
}

// ----------------------------------------------------------------- sync
export interface SyncResult {
    startedAt: string;
    finishedAt: string;
    full: boolean;
    /** Only bills dated on/after this day are read from Zoho (plus unpaid stored bills, see below). */
    fromDate: string;
    /** "linked": only bills tied to a BuildEstimate PO / mapped project are stored. "all": store every bill. */
    scope: "linked" | "all";
    listed: number;
    created: number;
    updated: number;
    unchanged: number;
    /** Checked in Zoho, not linked to BuildEstimate -> not stored. */
    skippedUnlinked: number;
    /** Older unpaid bills that were re-checked so payments made after the window are still picked up. */
    refreshedOlder: number;
    failed: number;
    markedDeleted: number;
    reallocated: number;
    /** Number of Zoho API calls this run made. */
    apiCalls: number;
    errors: { billId: string; error: string }[];
    fatalError?: string;
    /** The run was stopped by a user; what was fetched before that is kept. */
    cancelled?: boolean;
}

export interface SyncOptions {
    full?: boolean;
    /** YYYY-MM-DD. Default: 6 months ago. */
    fromDate?: string;
    /** Default "linked". */
    scope?: "linked" | "all";
    onProgress?: (p: { phase: string; done?: number; total?: number }) => void;
    /** Return true to stop the run as soon as possible (checked before every Zoho call and bill). */
    shouldCancel?: () => boolean;
}

export const DEFAULT_WINDOW_MONTHS = 6;

export function defaultFromDate(now: Date = new Date()): string {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - DEFAULT_WINDOW_MONTHS, now.getUTCDate()));
    return d.toISOString().slice(0, 10);
}

/** Returns a clean YYYY-MM-DD (not in the future, not before 2000) or null when invalid. */
export function parseFromDate(v: any, now: Date = new Date()): string | null {
    const s = String(v ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const t = Date.parse(`${s}T00:00:00Z`);
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) return null;
    if (s < "2000-01-01" || t > now.getTime()) return null;
    return s;
}

const dayBefore = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** What makes a Zoho bill "ours": a PO that exists in BuildEstimate, an explicit bill override, or a mapped Zoho project. */
interface LinkContext {
    poZohoIds: Set<string>;
    billOverrides: Set<string>;
    zohoProjects: Set<string>;
}

async function loadLinkContext(q: Q): Promise<LinkContext> {
    const [pos, maps] = await Promise.all([
        q(`SELECT DISTINCT zoho_purchase_order_id AS zid FROM purchase_orders WHERE COALESCE(zoho_purchase_order_id, '') <> ''`),
        q(`SELECT map_type, ref_id FROM zoho_bill_project_map`),
    ]);
    const ctx: LinkContext = { poZohoIds: new Set(), billOverrides: new Set(), zohoProjects: new Set() };
    for (const r of pos.rows) ctx.poZohoIds.add(String(r.zid));
    for (const r of maps.rows) (r.map_type === "bill" ? ctx.billOverrides : ctx.zohoProjects).add(String(r.ref_id));
    return ctx;
}

export function isLinkedToBuildEstimate(f: { zohoBillId: string; poIds: string[]; projectIds: string[] }, ctx: LinkContext): boolean {
    return (
        ctx.billOverrides.has(f.zohoBillId) ||
        f.poIds.some((id) => ctx.poZohoIds.has(id)) ||
        f.projectIds.some((id) => ctx.zohoProjects.has(id))
    );
}

const projectIdsOf = (b: ParsedBill) =>
    Array.from(new Set([b.zohoProjectId, ...b.lines.map((l) => l.zohoProjectId)].filter(Boolean) as string[]));

/**
 * Cost-aware, read-only sync.
 *
 *  - Zoho's bill list cannot be filtered by BuildEstimate project, so we (1) list only a DATE WINDOW of
 *    cheap headers (200 per call), (2) fetch the heavy bill detail ONLY for new/changed bills and (3) keep
 *    only the bills that are linked to BuildEstimate (scope "linked"). Unlinked bills are remembered in a
 *    tiny skip memo so they are not stored and not re-fetched.
 *  - Unpaid bills that are older than the window are re-checked through Zoho's status filters so a payment
 *    made today against an old bill is still reflected.
 *  - Re-running is idempotent: bills are keyed on the Zoho bill id.
 */
export async function syncBills(deps: BillsDeps, opts: SyncOptions = {}): Promise<SyncResult> {
    await ensureBillsSchema(deps);
    const pacer: Pacer = { last: 0, calls: 0, shouldCancel: opts.shouldCancel };
    const fromDate = parseFromDate(opts.fromDate) || defaultFromDate();
    const linkedOnly = opts.scope !== "all";
    const res: SyncResult = {
        startedAt: new Date().toISOString(), finishedAt: "", full: !!opts.full, fromDate, scope: linkedOnly ? "linked" : "all",
        listed: 0, created: 0, updated: 0, unchanged: 0, skippedUnlinked: 0, refreshedOlder: 0, failed: 0,
        markedDeleted: 0, reallocated: 0, apiCalls: 0, errors: [],
    };
    const finish = async () => {
        res.finishedAt = new Date().toISOString();
        res.apiCalls = pacer.calls;
        await setSetting(deps.q, "bills_last_sync", JSON.stringify(res));
        await setSetting(deps.q, "bills_sync_options", JSON.stringify({ fromDate, scope: res.scope }));
        return res;
    };

    const inWindow = (h: any) => {
        const d = dateOnly(h?.date);
        return !d || d >= fromDate;
    };

    // 1. Headers inside the date window (newest first). Cheap: 200 bills per call, no line items.
    //    Zoho is asked for the window (date_start); we also filter and stop locally, so even if a filter were
    //    ignored we never read past the window.
    const headers = new Map<string, any>();
    try {
        opts.onProgress?.({ phase: "listing" });
        for (let page = 1; page <= 500; page++) {
            const data = await zget(deps, pacer, `/bills?per_page=200&page=${page}&date_start=${fromDate}&sort_column=date&sort_order=D`);
            const rows: any[] = Array.isArray(data?.bills) ? data.bills : [];
            for (const b of rows) if (b?.bill_id && inWindow(b)) headers.set(String(b.bill_id), b);
            if (!data?.page_context?.has_more_page) break;
            if (rows.length > 0 && rows.every((b) => !inWindow(b))) break;
        }
    } catch (e: any) {
        if (e?.code === "CANCELLED") { res.cancelled = true; return finish(); }
        res.fatalError = describeBillsError(e);
        deps.log?.(`[zoho-bills] listing failed: ${e?.code || e?.message}`);
        return finish();
    }
    res.listed = headers.size;

    // 2. Local state
    const local = await deps.q(`SELECT zoho_bill_id, zoho_change_sig, deleted_in_zoho, status, to_char(bill_date, 'YYYY-MM-DD') AS bill_date_s FROM zoho_bills`);
    const localMap = new Map<string, { sig: string | null; deleted: boolean; status: string; date: string | null }>();
    for (const r of local.rows) {
        localMap.set(String(r.zoho_bill_id), {
            sig: r.zoho_change_sig, deleted: !!r.deleted_in_zoho, status: String(r.status || ""),
            date: r.bill_date_s || null,
        });
    }
    const skipRows = await deps.q(`SELECT zoho_bill_id, change_sig, po_ids, project_ids FROM zoho_bill_skip`);
    const skipMap = new Map<string, { sig: string | null; poIds: string[]; projectIds: string[] }>();
    for (const r of skipRows.rows) skipMap.set(String(r.zoho_bill_id), { sig: r.change_sig, poIds: r.po_ids || [], projectIds: r.project_ids || [] });
    const ctx = await loadLinkContext(deps.q);

    // 3. Older UNPAID bills we already store: re-check them via Zoho's status filters (a few cheap list calls),
    //    because paying / voiding an old bill moves it out of the date window's reach.
    const olderOpen = [...localMap.entries()].filter(
        ([id, l]) => !l.deleted && !headers.has(id) && l.date && l.date < fromDate && ["open", "overdue", "partially_paid"].includes(l.status)
    );
    const olderHeaders = new Map<string, any>();
    if (olderOpen.length > 0) {
        try {
            opts.onProgress?.({ phase: "listing" });
            const wanted = new Set(olderOpen.map(([id]) => id));
            for (const f of ["Status.Open", "Status.Overdue", "Status.PartiallyPaid"]) {
                for (let page = 1; page <= 200; page++) {
                    const data = await zget(deps, pacer, `/bills?per_page=200&page=${page}&filter_by=${f}&date_end=${dayBefore(fromDate)}`);
                    for (const b of Array.isArray(data?.bills) ? data.bills : []) {
                        if (b?.bill_id && wanted.has(String(b.bill_id))) olderHeaders.set(String(b.bill_id), b);
                    }
                    if (!data?.page_context?.has_more_page) break;
                }
            }
        } catch (e: any) {
            if (e?.code === "CANCELLED") { res.cancelled = true; return finish(); }
            res.fatalError = describeBillsError(e);
            return finish();
        }
    }

    // 4. Decide what to fetch in detail.
    const todo: { id: string; sig: string; header?: any }[] = [];
    for (const [id, h] of headers) {
        const sig = changeSignature(h);
        const l = localMap.get(id);
        const sk = skipMap.get(id);
        if (l) {
            if (opts.full || l.sig !== sig || l.deleted) todo.push({ id, sig });
            else res.unchanged++;
        } else if (sk && !opts.full && sk.sig === sig) {
            // Known and unlinked: only re-read if a BuildEstimate PO / project mapping appeared since.
            if (linkedOnly && isLinkedToBuildEstimate({ zohoBillId: id, poIds: sk.poIds, projectIds: sk.projectIds }, ctx)) todo.push({ id, sig });
            else if (!linkedOnly) todo.push({ id, sig });
            else res.skippedUnlinked++;
        } else {
            todo.push({ id, sig });
        }
    }
    for (const [id] of olderOpen) {
        const h = olderHeaders.get(id);
        const l = localMap.get(id)!;
        // Still unpaid & unchanged -> nothing to do. Changed or no longer unpaid (paid / void / deleted) -> re-read.
        if (h && changeSignature(h) === l.sig && !opts.full) continue;
        todo.push({ id, sig: h ? changeSignature(h) : "" });
        res.refreshedOlder++;
    }

    // 5. Fetch details of the changed bills only. One failure never aborts the run.
    for (let i = 0; i < todo.length; i++) {
        const { id, sig } = todo[i];
        if (opts.shouldCancel?.()) { res.cancelled = true; return finish(); }
        opts.onProgress?.({ phase: "fetching", done: i, total: todo.length });
        try {
            let data: any;
            try {
                data = await zget(deps, pacer, `/bills/${encodeURIComponent(id)}`);
            } catch (e: any) {
                // An older bill we store that no longer exists in Zoho was deleted there.
                if (e instanceof BillsError && e.code === "ZOHO_NOT_FOUND" && localMap.has(id)) {
                    await deps.q(`UPDATE zoho_bills SET deleted_in_zoho = TRUE, counts_as_billed = FALSE, updated_at = NOW() WHERE zoho_bill_id = $1`, [id]);
                    res.markedDeleted++;
                    continue;
                }
                throw e;
            }
            const detail = data?.bill;
            if (!detail?.bill_id) throw new BillsError("BAD_BILL", "Zoho returned no bill");
            const parsed = parseBill(detail);
            const alreadyStored = localMap.has(id);

            if (linkedOnly && !alreadyStored) {
                const linked = isLinkedToBuildEstimate({ zohoBillId: id, poIds: parsed.zohoPoIds, projectIds: projectIdsOf(parsed) }, ctx);
                if (!linked) {
                    // Not ours: remember (tiny row), do NOT store the bill, no PO call, no allocation work.
                    await deps.q(
                        `INSERT INTO zoho_bill_skip (zoho_bill_id, bill_date, change_sig, po_ids, project_ids, checked_at)
                         VALUES ($1,$2,$3,$4::text[],$5::text[],NOW())
                         ON CONFLICT (zoho_bill_id) DO UPDATE SET bill_date = EXCLUDED.bill_date, change_sig = EXCLUDED.change_sig,
                           po_ids = EXCLUDED.po_ids, project_ids = EXCLUDED.project_ids, checked_at = NOW()`,
                        [id, parsed.billDate, sig, parsed.zohoPoIds, projectIdsOf(parsed)]
                    );
                    res.skippedUnlinked++;
                    continue;
                }
            }

            await ensurePoCache(deps, pacer, parsed);
            const r = await storeBill(deps, detail, { sig: sig || null });
            await deps.q(`DELETE FROM zoho_bill_skip WHERE zoho_bill_id = $1`, [id]);
            if (r.created) res.created++;
            else res.updated++;
        } catch (e: any) {
            if (e?.code === "CANCELLED") { res.cancelled = true; return finish(); }
            if (e instanceof BillsError && ["ZOHO_SCOPE_MISSING", "ZOHO_AUTH_FAILED", "ZOHO_NOT_CONFIGURED", "ZOHO_NOT_CONNECTED", "ZOHO_RATE_LIMITED"].includes(e.code)) {
                res.fatalError = describeBillsError(e);
                return finish();
            }
            res.failed++;
            res.errors.push({ billId: id, error: String(e?.message || e).slice(0, 300) });
        }
    }

    // 6. Stored bills inside the window that Zoho no longer lists were deleted there: stop counting them.
    //    (Older bills are covered in step 4; a stale/empty listing can never zero the books.)
    if (headers.size > 0) {
        const gone = [...localMap.entries()]
            .filter(([id, l]) => !headers.has(id) && !l.deleted && (!l.date || l.date >= fromDate))
            .map(([id]) => id);
        if (gone.length) {
            const r = await deps.q(
                `UPDATE zoho_bills SET deleted_in_zoho = TRUE, counts_as_billed = FALSE, updated_at = NOW()
                  WHERE zoho_bill_id = ANY($1::text[]) RETURNING id`,
                [gone]
            );
            res.markedDeleted += r.rows.length;
        }
        // Skip-memo rows for bills that vanished from the window are dropped too (keeps the memo tiny).
        await deps.q(`DELETE FROM zoho_bill_skip WHERE (bill_date IS NULL OR bill_date >= $1) AND NOT (zoho_bill_id = ANY($2::text[]))`, [fromDate, [...headers.keys()]]);
    }

    // 7. Re-resolve bills whose PO / project link was unresolved (a PO synced later, a new mapping...).
    res.reallocated = await reallocateUnresolved(deps);
    return finish();
}

/** Options the last sync used (so the UI can pre-fill the date), plus the defaults. */
export async function getSyncOptions(deps: BillsDeps): Promise<{ fromDate: string; scope: "linked" | "all"; defaultFromDate: string }> {
    await ensureBillsSchema(deps);
    let saved: any = null;
    try { const v = await getSetting(deps.q, "bills_sync_options"); saved = v ? JSON.parse(v) : null; } catch { /* ignore */ }
    return {
        fromDate: parseFromDate(saved?.fromDate) || defaultFromDate(),
        scope: saved?.scope === "all" ? "all" : "linked",
        defaultFromDate: defaultFromDate(),
    };
}

/**
 * Removes from OUR copy the stored bills that resolve to no BuildEstimate PO and no project (the old
 * "Unassigned" rows) and remembers them in the skip memo so they are not fetched again. Only the new
 * zoho_bill* tables are touched; nothing in Zoho Books or in any existing table changes.
 */
export async function pruneUnlinkedBills(deps: BillsDeps): Promise<{ removed: number }> {
    await ensureBillsSchema(deps);
    const r = await deps.q(
        `SELECT b.id, b.zoho_bill_id, to_char(b.bill_date, 'YYYY-MM-DD') AS bill_date, b.zoho_change_sig,
                COALESCE(ARRAY(SELECT jsonb_array_elements_text(b.zoho_purchaseorder_ids)), '{}') AS po_ids,
                ARRAY(SELECT DISTINCT i.zoho_project_id FROM zoho_bill_items i WHERE i.bill_id = b.id AND i.zoho_project_id IS NOT NULL) AS project_ids
           FROM zoho_bills b
          WHERE NOT EXISTS (SELECT 1 FROM zoho_bill_allocations a WHERE a.bill_id = b.id AND (a.po_id IS NOT NULL OR a.project_id IS NOT NULL))`
    );
    let removed = 0;
    for (let i = 0; i < r.rows.length; i += 500) {
        const chunk = r.rows.slice(i, i + 500);
        await deps.tx(async (q) => {
            for (const b of chunk) {
                await q(
                    `INSERT INTO zoho_bill_skip (zoho_bill_id, bill_date, change_sig, po_ids, project_ids)
                     VALUES ($1,$2,$3,$4::text[],$5::text[])
                     ON CONFLICT (zoho_bill_id) DO UPDATE SET bill_date = EXCLUDED.bill_date, change_sig = EXCLUDED.change_sig,
                       po_ids = EXCLUDED.po_ids, project_ids = EXCLUDED.project_ids, checked_at = NOW()`,
                    [b.zoho_bill_id, b.bill_date, b.zoho_change_sig, b.po_ids, b.project_ids]
                );
            }
            await q(`DELETE FROM zoho_bills WHERE id = ANY($1::uuid[])`, [chunk.map((b: any) => b.id)]);
        });
        removed += chunk.length;
    }
    return { removed };
}

/** DB-only: rebuild allocations of bills that still have an unresolved PO or project link. */
export async function reallocateUnresolved(deps: BillsDeps): Promise<number> {
    const r = await deps.q(
        `SELECT DISTINCT b.id, b.raw, b.deleted_in_zoho FROM zoho_bills b
           JOIN zoho_bill_allocations a ON a.bill_id = b.id
          WHERE b.raw IS NOT NULL AND (a.project_id IS NULL OR (a.zoho_po_id IS NOT NULL AND a.po_id IS NULL))`
    );
    let n = 0;
    for (const row of r.rows) {
        const detail = typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw;
        await storeBill(deps, detail, { deletedInZoho: !!row.deleted_in_zoho });
        n++;
    }
    return n;
}

/** DB-only: rebuild allocations touched by a mapping change (no Zoho calls). */
export async function reallocateFor(deps: BillsDeps, f: { zohoProjectId?: string; zohoBillId?: string }): Promise<number> {
    let rows: any[] = [];
    if (f.zohoBillId) {
        rows = (await deps.q(`SELECT raw, deleted_in_zoho FROM zoho_bills WHERE zoho_bill_id = $1 AND raw IS NOT NULL`, [f.zohoBillId])).rows;
    } else if (f.zohoProjectId) {
        rows = (await deps.q(
            `SELECT DISTINCT b.id, b.raw, b.deleted_in_zoho FROM zoho_bills b
              WHERE b.raw IS NOT NULL AND (b.zoho_project_id = $1
                 OR EXISTS (SELECT 1 FROM zoho_bill_items i WHERE i.bill_id = b.id AND i.zoho_project_id = $1))`,
            [f.zohoProjectId]
        )).rows;
    }
    for (const row of rows) {
        const detail = typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw;
        await storeBill(deps, detail, { deletedInZoho: !!row.deleted_in_zoho });
    }
    return rows.length;
}

export async function getLastSync(deps: BillsDeps): Promise<SyncResult | null> {
    await ensureBillsSchema(deps);
    const v = await getSetting(deps.q, "bills_last_sync");
    try { return v ? JSON.parse(v) : null; } catch { return null; }
}

// ----------------------------------------------------------------- queries
const n2 = (v: any) => round2(num(v));

export interface BillListFilter {
    projectId?: string;
    poId?: string;
    status?: string;
    search?: string;
    unassigned?: boolean;
    includeDeleted?: boolean;
    limit?: number;
    offset?: number;
}

export async function listBills(deps: BillsDeps, f: BillListFilter) {
    await ensureBillsSchema(deps);
    const where: string[] = ["1=1"];
    const params: any[] = [];
    const p = (v: any) => { params.push(v); return `$${params.length}`; };
    if (!f.includeDeleted) where.push("b.deleted_in_zoho = FALSE");
    if (f.status && f.status !== "all") where.push(`b.status = ${p(f.status.toLowerCase())}`);
    let projParam: string | null = null;
    if (f.projectId && f.projectId !== "all") {
        projParam = p(f.projectId);
        where.push(`EXISTS (SELECT 1 FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.project_id = ${projParam})`);
    }
    let poParam: string | null = null;
    if (f.poId) {
        poParam = p(f.poId);
        where.push(`EXISTS (SELECT 1 FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.po_id::text = ${poParam})`);
    }
    if (f.unassigned) where.push(`EXISTS (SELECT 1 FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.project_id IS NULL)`);
    if (f.search) {
        const s = p(`%${f.search}%`);
        where.push(`(b.bill_number ILIKE ${s} OR b.vendor_name ILIKE ${s} OR a.po_numbers ILIKE ${s} OR a.project_names ILIKE ${s} OR b.zoho_project_name ILIKE ${s})`);
    }
    const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 500);
    const offset = Math.max(Number(f.offset) || 0, 0);

    const base = `
      FROM zoho_bills b
      LEFT JOIN LATERAL (
        SELECT
          string_agg(DISTINCT COALESCE(po.po_number, pc.zoho_po_number), ', ')
            FILTER (WHERE COALESCE(po.po_number, pc.zoho_po_number) IS NOT NULL) AS po_numbers,
          string_agg(DISTINCT p.name, ', ') FILTER (WHERE p.name IS NOT NULL) AS project_names,
          array_remove(array_agg(DISTINCT al.project_id), NULL) AS project_ids,
          array_remove(array_agg(DISTINCT al.po_id::text), NULL) AS po_ids,
          BOOL_OR(al.project_id IS NULL) AS has_unassigned
        FROM zoho_bill_allocations al
        LEFT JOIN purchase_orders po ON po.id = al.po_id
        LEFT JOIN zoho_po_cache pc ON pc.zoho_po_id = al.zoho_po_id
        LEFT JOIN boq_projects p ON p.id = al.project_id
        WHERE al.bill_id = b.id
      ) a ON TRUE
      WHERE ${where.join(" AND ")}`;

    const rows = await deps.q(
        `SELECT b.id, b.zoho_bill_id, b.bill_number, b.vendor_name, b.bill_date, b.due_date, b.status, b.currency_code,
                b.sub_total, b.tax_total, b.total, b.paid_amount, b.balance, b.counts_as_billed, b.deleted_in_zoho,
                a.po_numbers, a.po_ids, a.project_ids, a.has_unassigned,
                COALESCE(a.project_names, b.zoho_project_name) AS project_name
                ${projParam ? `, (SELECT COALESCE(SUM(x.amount_total),0) FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.project_id = ${projParam}) AS project_allocated_total` : ""}
                ${poParam ? `, (SELECT COALESCE(SUM(x.amount_total),0) FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.po_id::text = ${poParam}) AS po_allocated_total,
                   (SELECT COALESCE(SUM(x.amount_tax),0) FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.po_id::text = ${poParam}) AS po_allocated_tax,
                   (SELECT COALESCE(SUM(x.amount_paid),0) FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.po_id::text = ${poParam}) AS po_allocated_paid,
                   (SELECT COALESCE(SUM(x.amount_outstanding),0) FROM zoho_bill_allocations x WHERE x.bill_id = b.id AND x.po_id::text = ${poParam}) AS po_allocated_outstanding` : ""}
         ${base}
         ORDER BY b.bill_date DESC NULLS LAST, b.bill_number DESC
         LIMIT ${limit} OFFSET ${offset}`,
        params
    );
    const cnt = await deps.q(`SELECT COUNT(*)::int AS c ${base}`, params);
    return {
        total: cnt.rows[0]?.c ?? 0,
        bills: rows.rows.map((r) => ({
            id: r.id,
            zohoBillId: r.zoho_bill_id,
            billNumber: r.bill_number,
            vendorName: r.vendor_name,
            poNumber: r.po_numbers || "",
            poIds: r.po_ids || [],
            billDate: r.bill_date instanceof Date ? r.bill_date.toISOString().slice(0, 10) : r.bill_date,
            dueDate: r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : r.due_date,
            billAmount: n2(r.sub_total),
            taxAmount: n2(r.tax_total),
            totalAmount: n2(r.total),
            paidAmount: n2(r.paid_amount),
            outstandingAmount: r.counts_as_billed ? n2(r.balance) : 0,
            status: r.status,
            countsAsBilled: !!r.counts_as_billed,
            deletedInZoho: !!r.deleted_in_zoho,
            projectName: r.project_name || (r.has_unassigned ? "Unassigned" : ""),
            projectIds: r.project_ids || [],
            unassigned: !!r.has_unassigned,
            currencyCode: r.currency_code || "INR",
            ...(projParam ? { projectAllocatedTotal: n2(r.project_allocated_total) } : {}),
            // When filtered to one PO, a bill that also covers other POs shows only THIS PO's share.
            ...(poParam ? {
                poAllocated: {
                    total: n2(r.po_allocated_total), tax: n2(r.po_allocated_tax),
                    paid: n2(r.po_allocated_paid), outstanding: r.counts_as_billed ? n2(r.po_allocated_outstanding) : 0,
                },
            } : {}),
        })),
    };
}

export async function getBillDetail(deps: BillsDeps, id: string) {
    await ensureBillsSchema(deps);
    const b = await deps.q(`SELECT * FROM zoho_bills WHERE id::text = $1 OR zoho_bill_id = $1`, [id]);
    const bill = b.rows[0];
    if (!bill) return null;
    const items = await deps.q(
        `SELECT i.*, poi.item AS po_item_name, poi.qty AS po_item_qty
           FROM zoho_bill_items i LEFT JOIN purchase_order_items poi ON poi.id = i.po_item_id
          WHERE i.bill_id = $1 ORDER BY i.line_key`,
        [bill.id]
    );
    const allocs = await deps.q(
        `SELECT al.*, po.po_number, po.total AS po_total, pc.zoho_po_number, p.name AS project_name
           FROM zoho_bill_allocations al
           LEFT JOIN purchase_orders po ON po.id = al.po_id
           LEFT JOIN zoho_po_cache pc ON pc.zoho_po_id = al.zoho_po_id
           LEFT JOIN boq_projects p ON p.id = al.project_id
          WHERE al.bill_id = $1`,
        [bill.id]
    );
    return {
        id: bill.id,
        zohoBillId: bill.zoho_bill_id,
        billNumber: bill.bill_number,
        referenceNumber: bill.reference_number,
        vendorName: bill.vendor_name,
        billDate: bill.bill_date instanceof Date ? bill.bill_date.toISOString().slice(0, 10) : bill.bill_date,
        dueDate: bill.due_date instanceof Date ? bill.due_date.toISOString().slice(0, 10) : bill.due_date,
        status: bill.status,
        countsAsBilled: !!bill.counts_as_billed,
        deletedInZoho: !!bill.deleted_in_zoho,
        currencyCode: bill.currency_code || "INR",
        billAmount: n2(bill.sub_total),
        taxAmount: n2(bill.tax_total),
        totalAmount: n2(bill.total),
        paidAmount: n2(bill.paid_amount),
        outstandingAmount: bill.counts_as_billed ? n2(bill.balance) : 0,
        zohoProjectId: bill.zoho_project_id,
        zohoProjectName: bill.zoho_project_name,
        lastSyncedAt: bill.updated_at,
        lines: items.rows.map((i) => ({
            name: i.name,
            description: i.description,
            quantity: num(i.quantity),
            rate: n2(i.rate),
            amount: n2(i.item_total),
            taxPercentage: i.tax_percentage === null ? null : num(i.tax_percentage),
            zohoPoItemId: i.zoho_po_item_id,
            matchedPoItemId: i.po_item_id,
            matchedPoItemName: i.po_item_name,
            matchedPoItemQty: i.po_item_qty === null || i.po_item_qty === undefined ? null : num(i.po_item_qty),
            zohoProjectId: i.zoho_project_id,
        })),
        allocations: allocs.rows.map((a) => ({
            poId: a.po_id,
            poNumber: a.po_number || a.zoho_po_number || null,
            poTotal: a.po_total === null || a.po_total === undefined ? null : n2(a.po_total),
            zohoPoId: a.zoho_po_id,
            projectId: a.project_id,
            projectName: a.project_name || null,
            projectSource: a.project_source,
            total: n2(a.amount_total),
            tax: n2(a.amount_tax),
            paid: n2(a.amount_paid),
            outstanding: n2(a.amount_outstanding),
        })),
    };
}

/** Project-wise financials. Bills are summed from allocations, so no bill is counted twice. */
export async function projectFinancials(deps: BillsDeps, f: { projectId?: string; from?: string; to?: string } = {}) {
    await ensureBillsSchema(deps);
    const params: any[] = [];
    const p = (v: any) => { params.push(v); return `$${params.length}`; };
    const poRange: string[] = [];
    const billRange: string[] = [];
    if (f.from) { const s = p(f.from); billRange.push(`b.bill_date >= ${s}::date`); poRange.push(`po.created_at >= ${s}::date`); }
    if (f.to) { const s = p(f.to); billRange.push(`b.bill_date < (${s}::date + INTERVAL '1 day')`); poRange.push(`po.created_at < (${s}::date + INTERVAL '1 day')`); }
    const statusList = COMMITTED_PO_STATUSES.map((s) => `'${s}'`).join(",");
    const projFilter = f.projectId && f.projectId !== "all" ? p(f.projectId) : null;

    const r = await deps.q(
        `WITH po_c AS (
            SELECT po.id, po.project_id, COALESCE(po.total, 0)::numeric AS po_total
              FROM purchase_orders po
             WHERE LOWER(COALESCE(po.status, '')) IN (${statusList}) ${poRange.length ? "AND " + poRange.join(" AND ") : ""}
         ),
         billed_po AS (
            SELECT al.po_id, SUM(al.amount_total) AS billed
              FROM zoho_bill_allocations al JOIN zoho_bills b ON b.id = al.bill_id AND b.counts_as_billed
             WHERE al.po_id IS NOT NULL
             GROUP BY al.po_id
         ),
         po_part AS (
            SELECT c.project_id,
                   COUNT(*) AS po_count,
                   SUM(c.po_total) AS approved_po_amount,
                   SUM(GREATEST(c.po_total - COALESCE(bp.billed, 0), 0)) AS unbilled_po_balance,
                   SUM(GREATEST(COALESCE(bp.billed, 0) - c.po_total, 0)) AS over_billed
              FROM po_c c LEFT JOIN billed_po bp ON bp.po_id = c.id
             GROUP BY c.project_id
         ),
         bill_part AS (
            SELECT al.project_id,
                   COUNT(DISTINCT al.bill_id) AS bill_count,
                   SUM(al.amount_total) AS actual_billed_amount,
                   SUM(al.amount_tax) AS billed_tax,
                   SUM(al.amount_paid) AS paid_amount,
                   SUM(al.amount_outstanding) AS outstanding_amount,
                   SUM(CASE WHEN al.po_id IS NULL THEN al.amount_total ELSE 0 END) AS billed_without_po
              FROM zoho_bill_allocations al JOIN zoho_bills b ON b.id = al.bill_id AND b.counts_as_billed
             ${billRange.length ? "WHERE " + billRange.join(" AND ") : ""}
             GROUP BY al.project_id
         )
         SELECT COALESCE(pp.project_id, bp.project_id) AS project_id,
                COALESCE(p.name, CASE WHEN COALESCE(pp.project_id, bp.project_id) IS NULL THEN 'Unassigned (no project link)' ELSE COALESCE(pp.project_id, bp.project_id) END) AS project_name,
                p.client AS client_name,
                COALESCE(pp.po_count, 0)::int AS po_count,
                COALESCE(bp.bill_count, 0)::int AS bill_count,
                COALESCE(pp.approved_po_amount, 0) AS approved_po_amount,
                COALESCE(bp.actual_billed_amount, 0) AS actual_billed_amount,
                COALESCE(bp.billed_tax, 0) AS billed_tax,
                COALESCE(bp.paid_amount, 0) AS paid_amount,
                COALESCE(bp.outstanding_amount, 0) AS outstanding_amount,
                COALESCE(pp.unbilled_po_balance, 0) AS unbilled_po_balance,
                COALESCE(pp.over_billed, 0) AS over_billed,
                COALESCE(bp.billed_without_po, 0) AS billed_without_po
           FROM po_part pp
           FULL OUTER JOIN bill_part bp ON bp.project_id = pp.project_id
           LEFT JOIN boq_projects p ON p.id = COALESCE(pp.project_id, bp.project_id)
          ${projFilter ? `WHERE COALESCE(pp.project_id, bp.project_id) = ${projFilter}` : ""}
          ORDER BY (COALESCE(pp.project_id, bp.project_id) IS NULL), COALESCE(bp.actual_billed_amount, 0) DESC, project_name`,
        params
    );
    const records = r.rows.map((x) => ({
        project_id: x.project_id,
        project_name: x.project_name,
        client_name: x.client_name,
        po_count: x.po_count,
        bill_count: x.bill_count,
        approved_po_amount: n2(x.approved_po_amount),
        actual_billed_amount: n2(x.actual_billed_amount),
        billed_tax: n2(x.billed_tax),
        paid_amount: n2(x.paid_amount),
        outstanding_amount: n2(x.outstanding_amount),
        unbilled_po_balance: n2(x.unbilled_po_balance),
        over_billed: n2(x.over_billed),
        billed_without_po: n2(x.billed_without_po),
    }));
    const sum = (k: keyof (typeof records)[number]) => round2(records.reduce((s, x) => s + num(x[k]), 0));
    return {
        records,
        totals: {
            approved_po_amount: sum("approved_po_amount"),
            actual_billed_amount: sum("actual_billed_amount"),
            paid_amount: sum("paid_amount"),
            outstanding_amount: sum("outstanding_amount"),
            unbilled_po_balance: sum("unbilled_po_balance"),
            over_billed: sum("over_billed"),
            billed_without_po: sum("billed_without_po"),
            bill_count: records.reduce((s, x) => s + x.bill_count, 0),
        },
    };
}

/** Per-PO billing position (partial billing / multiple bills per PO). */
export async function poBilling(deps: BillsDeps, f: { projectId?: string; poId?: string } = {}) {
    await ensureBillsSchema(deps);
    const params: any[] = [];
    const p = (v: any) => { params.push(v); return `$${params.length}`; };
    const where: string[] = [];
    if (f.projectId && f.projectId !== "all") where.push(`po.project_id = ${p(f.projectId)}`);
    if (f.poId) where.push(`po.id::text = ${p(f.poId)}`);
    const r = await deps.q(
        `SELECT po.id, po.po_number, po.project_id, po.vendor_name, po.status, COALESCE(po.total,0) AS po_total,
                COALESCE(x.billed,0) AS billed, COALESCE(x.paid,0) AS paid, COALESCE(x.outstanding,0) AS outstanding,
                COALESCE(x.bill_count,0)::int AS bill_count
           FROM purchase_orders po
           LEFT JOIN (
              SELECT al.po_id, SUM(al.amount_total) AS billed, SUM(al.amount_paid) AS paid,
                     SUM(al.amount_outstanding) AS outstanding, COUNT(DISTINCT al.bill_id) AS bill_count
                FROM zoho_bill_allocations al JOIN zoho_bills b ON b.id = al.bill_id AND b.counts_as_billed
               WHERE al.po_id IS NOT NULL GROUP BY al.po_id
           ) x ON x.po_id = po.id
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY po.po_number`,
        params
    );
    return r.rows
        .filter((x) => x.bill_count > 0 || COMMITTED_PO_STATUSES.includes(String(x.status || "").toLowerCase()))
        .map((x) => {
            const committed = COMMITTED_PO_STATUSES.includes(String(x.status || "").toLowerCase());
            const poTotal = n2(x.po_total);
            const billed = n2(x.billed);
            return {
                poId: x.id, poNumber: x.po_number, projectId: x.project_id, vendorName: x.vendor_name, status: x.status,
                poTotal, billed, paid: n2(x.paid), outstanding: n2(x.outstanding), billCount: x.bill_count,
                unbilledBalance: committed ? round2(Math.max(poTotal - billed, 0)) : 0,
                overBilled: round2(Math.max(billed - poTotal, 0)),
            };
        });
}

/** Line-level billed qty/amount for one PO, matched through the Zoho line/item ids. */
export async function poLineBilling(deps: BillsDeps, poId: string) {
    await ensureBillsSchema(deps);
    const items = await deps.q(
        `SELECT poi.id, poi.item, poi.unit, poi.qty, poi.amount,
                COALESCE(s.billed_qty, 0) AS billed_qty, COALESCE(s.billed_amount, 0) AS billed_amount
           FROM purchase_order_items poi
           LEFT JOIN (
              SELECT i.po_item_id, SUM(i.quantity) AS billed_qty, SUM(i.item_total) AS billed_amount
                FROM zoho_bill_items i JOIN zoho_bills b ON b.id = i.bill_id AND b.counts_as_billed
               WHERE i.po_item_id IS NOT NULL GROUP BY i.po_item_id
           ) s ON s.po_item_id = poi.id
          WHERE poi.po_id::text = $1
          ORDER BY poi.created_at, poi.item`,
        [poId]
    );
    const unmatched = await deps.q(
        `SELECT COUNT(*)::int AS c, COALESCE(SUM(i.item_total),0) AS amt
           FROM zoho_bill_items i
           JOIN zoho_bills b ON b.id = i.bill_id AND b.counts_as_billed
           JOIN zoho_bill_allocations al ON al.bill_id = b.id AND al.po_id::text = $1
          WHERE i.po_item_id IS NULL AND (i.zoho_po_id IS NOT DISTINCT FROM al.zoho_po_id)`,
        [poId]
    );
    return {
        lines: items.rows.map((x) => ({
            itemId: x.id, item: x.item, unit: x.unit,
            orderedQty: num(x.qty), orderedAmount: n2(x.amount),
            billedQty: num(x.billed_qty), billedAmount: n2(x.billed_amount),
            balanceQty: round2(Math.max(num(x.qty) - num(x.billed_qty), 0)),
        })),
        unmatchedBillLines: { count: unmatched.rows[0]?.c ?? 0, amount: n2(unmatched.rows[0]?.amt) },
    };
}

// --------------------------------------------------------------- mapping
export async function mappingOverview(deps: BillsDeps) {
    await ensureBillsSchema(deps);
    const [projects, maps, unmappedZoho, unassigned] = await Promise.all([
        deps.q(`SELECT id, name, client FROM boq_projects ORDER BY name ASC`),
        deps.q(`SELECT m.map_type, m.ref_id, m.project_id, m.label, p.name AS project_name
                  FROM zoho_bill_project_map m LEFT JOIN boq_projects p ON p.id = m.project_id ORDER BY m.mapped_at DESC`),
        deps.q(
            `WITH z AS (
                SELECT b.id AS bill_id, b.zoho_project_id AS zid, b.zoho_project_name AS zname FROM zoho_bills b WHERE b.zoho_project_id IS NOT NULL
                UNION ALL
                SELECT i.bill_id, i.zoho_project_id, NULL FROM zoho_bill_items i WHERE i.zoho_project_id IS NOT NULL
             )
             SELECT z.zid AS zoho_project_id, MAX(z.zname) AS zoho_project_name,
                    COUNT(DISTINCT z.bill_id)::int AS bill_count
               FROM z
              WHERE NOT EXISTS (SELECT 1 FROM zoho_bill_project_map m WHERE m.map_type = 'zoho_project' AND m.ref_id = z.zid)
                AND EXISTS (SELECT 1 FROM zoho_bill_allocations a WHERE a.bill_id = z.bill_id AND a.project_id IS NULL)
              GROUP BY z.zid ORDER BY bill_count DESC`
        ),
        deps.q(
            `SELECT b.id, b.zoho_bill_id, b.bill_number, b.vendor_name, b.total, b.status
               FROM zoho_bills b
              WHERE b.counts_as_billed AND EXISTS (SELECT 1 FROM zoho_bill_allocations a WHERE a.bill_id = b.id AND a.project_id IS NULL)
              ORDER BY b.bill_date DESC NULLS LAST LIMIT 300`
        ),
    ]);
    const byName = new Map<string, any[]>();
    for (const pr of projects.rows) {
        const k = String(pr.name || "").trim().toLowerCase();
        if (!k) continue;
        byName.set(k, [...(byName.get(k) || []), pr]);
    }
    return {
        projects: projects.rows,
        mappings: maps.rows,
        unmappedZohoProjects: unmappedZoho.rows.map((z) => ({
            ...z,
            // Suggestion ONLY (exact, case-insensitive name equality). Never applied automatically.
            suggestion: z.zoho_project_name ? (byName.get(String(z.zoho_project_name).trim().toLowerCase()) || []).map((x) => ({ id: x.id, name: x.name })) : [],
        })),
        unassignedBills: unassigned.rows.map((b) => ({ ...b, total: n2(b.total) })),
    };
}

export async function setMapping(
    deps: BillsDeps,
    m: { type: "zoho_project" | "bill"; refId: string; projectId: string; label?: string; userId?: string }
) {
    await ensureBillsSchema(deps);
    if (m.type !== "zoho_project" && m.type !== "bill") throw new BillsError("BAD_REQUEST", "Invalid mapping type");
    if (!m.refId || !m.projectId) throw new BillsError("BAD_REQUEST", "refId and projectId are required");
    const p = await deps.q(`SELECT id FROM boq_projects WHERE id = $1`, [m.projectId]);
    if (!p.rows.length) throw new BillsError("NOT_FOUND", "BuildEstimate project not found");
    await deps.q(
        `INSERT INTO zoho_bill_project_map (map_type, ref_id, project_id, label, mapped_by, mapped_at)
         VALUES ($1,$2,$3,$4,$5,NOW())
         ON CONFLICT (map_type, ref_id) DO UPDATE SET project_id = EXCLUDED.project_id, label = EXCLUDED.label,
           mapped_by = EXCLUDED.mapped_by, mapped_at = NOW()`,
        [m.type, m.refId, m.projectId, m.label ?? null, m.userId ?? null]
    );
    return m.type === "bill" ? reallocateFor(deps, { zohoBillId: m.refId }) : reallocateFor(deps, { zohoProjectId: m.refId });
}

export async function removeMapping(deps: BillsDeps, type: "zoho_project" | "bill", refId: string) {
    await ensureBillsSchema(deps);
    await deps.q(`DELETE FROM zoho_bill_project_map WHERE map_type = $1 AND ref_id = $2`, [type, refId]);
    return type === "bill" ? reallocateFor(deps, { zohoBillId: refId }) : reallocateFor(deps, { zohoProjectId: refId });
}