import type { Express, Request, Response } from "express";
import { randomUUID } from "crypto";
import { pool, query } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { ensureMaterialPriceHistory } from "./material_price_history";

/**
 * VENDOR-CREATED QUOTES -> ADMIN QUOTE APPROVALS  (additive / isolated)
 *
 * Uses its own tables (vendor_quotes, vendor_quote_items) so nothing appears in
 * Material Approvals or the existing Quotes module. `materials` is written ONLY
 * when an approver approves a line. Rejection only marks the line.
 */

const VENDOR = "supplier";
const APPROVERS = ["admin", "software_team", "purchase_team", "finance_team"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RATE = 99_999_999; // materials.rate can be DECIMAL(10,2)
const MAX_ITEMS = 300;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const str = (v: unknown, max = 500): string | null => {
    const t = String(v ?? "").trim().slice(0, max);
    return t === "" ? null : t;
};
const money = (v: unknown): number | null => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
/** Same item = same name, and same brand (a blank brand matches any brand). */
const sameItem = (n1: unknown, b1: unknown, n2: unknown, b2: unknown) =>
    norm(n1) === norm(n2) && (!norm(b1) || !norm(b2) || norm(b1) === norm(b2));

class HttpError extends Error {
    constructor(public status: number, message: string, public extra: Record<string, any> = {}) {
        super(message);
    }
}

function fail(res: Response, err: any, fallback: string) {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message, ...err.extra });
    console.error(`[vendor-quotes] ${fallback}:`, err?.message || err);
    return res.status(500).json({ message: fallback });
}

let ensured: Promise<void> | null = null;
function ensureTables(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        const stmts = [
            `CREATE TABLE IF NOT EXISTS vendor_quotes (
         id UUID PRIMARY KEY,
         quote_number TEXT NOT NULL UNIQUE,
         shop_id UUID NOT NULL,
         vendor_user_id TEXT NOT NULL,
         vendor_name TEXT,
         title TEXT NOT NULL,
         notes TEXT,
         status TEXT NOT NULL DEFAULT 'draft',
         created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         submitted_at TIMESTAMPTZ)`,
            `CREATE TABLE IF NOT EXISTS vendor_quote_items (
         id UUID PRIMARY KEY,
         quote_id UUID NOT NULL REFERENCES vendor_quotes(id) ON DELETE CASCADE,
         item_type TEXT NOT NULL,
         material_id TEXT,
         name TEXT NOT NULL,
         code TEXT,
         unit TEXT,
         current_rate NUMERIC,
         proposed_rate NUMERIC,
         category TEXT, subcategory TEXT, brandname TEXT, modelnumber TEXT,
         technicalspecification TEXT, hsn_code TEXT, sac_code TEXT, remarks TEXT,
         sort_order INT NOT NULL DEFAULT 0,
         decision TEXT NOT NULL DEFAULT 'pending',
         decided_by TEXT, decided_by_name TEXT, decided_at TIMESTAMPTZ,
         reject_reason TEXT,
         result_material_id TEXT)`,
            `ALTER TABLE vendor_quotes ADD COLUMN IF NOT EXISTS valid_until TEXT`,
            `ALTER TABLE vendor_quote_items ADD COLUMN IF NOT EXISTS quantity NUMERIC`,
            `ALTER TABLE vendor_quotes ADD COLUMN IF NOT EXISTS delivery_schedule TEXT`,
            `ALTER TABLE vendor_quotes ADD COLUMN IF NOT EXISTS delivery_date TEXT`,
            `ALTER TABLE vendor_quotes ADD COLUMN IF NOT EXISTS completion_period TEXT`,
            `ALTER TABLE vendor_quotes ADD COLUMN IF NOT EXISTS payment_terms TEXT`,
            `CREATE INDEX IF NOT EXISTS idx_vq_vendor ON vendor_quotes (vendor_user_id)`,
            `CREATE INDEX IF NOT EXISTS idx_vqi_quote ON vendor_quote_items (quote_id)`,
        ];
        try {
            for (const s of stmts) await query(s);
        } catch (err) {
            ensured = null;
            throw err;
        }
    })();
    return ensured;
}

type Runner = { query: (sql: string, params?: any[]) => Promise<any> };
const db: Runner = { query: (s, p) => query(s, p) };

async function ownedShop(runner: Runner, shopId: unknown, userId: string) {
    const id = String(shopId || "");
    if (!UUID_RE.test(id)) throw new HttpError(400, "Select a shop.");
    const r = await runner.query(
        `SELECT id::text AS id, name FROM shops
      WHERE id::text = $1 AND owner_id::text = $2
        AND approved IS TRUE AND COALESCE(disabled, false) = false`,
        [id, userId],
    );
    if (!r.rows[0]) throw new HttpError(403, "This shop is not yours or is not approved yet.");
    return r.rows[0] as { id: string; name: string };
}

/** Active materials of one shop, with the template each one is built on. */
async function shopMaterials(runner: Runner, shopId: string) {
    const r = await runner.query(
        `SELECT m.id::text AS id, COALESCE(mt.name, m.name) AS name, m.name AS own_name,
            COALESCE(mt.code, m.code) AS code, m.rate, m.unit,
            COALESCE(m.category, mt.category) AS category,
            COALESCE(m.subcategory, mt.subcategory) AS subcategory,
            m.brandname, m.modelnumber, m.technicalspecification, m.hsn_code, m.sac_code,
            m.template_id::text AS template_id, mt.name AS template_name
       FROM materials m
       LEFT JOIN material_templates mt ON mt.id = m.template_id
      WHERE m.shop_id::text = $1
        AND COALESCE(m.disabled, false) = false
        AND m.approved IS NOT FALSE
        AND NOT EXISTS (SELECT 1 FROM archive_records ar
                         WHERE ar.module = 'materials' AND ar.origin_id = m.id::text
                           AND ar.status IN ('archived', 'trashed'))
      ORDER BY 2 ASC`,
        [shopId],
    );
    return r.rows as any[];
}

const findInShop = (materials: any[], name: unknown, brand: unknown) =>
    materials.find((m) => sameItem(name, brand, m.name, m.brandname) || sameItem(name, brand, m.own_name, m.brandname));

/**
 * Builds clean line rows from client input. Existing-material details and the
 * current rate always come from the database, never from the client.
 */
async function buildLines(runner: Runner, shopId: string, raw: any[], submit: boolean, quoteId: string) {
    if (raw.length > MAX_ITEMS) throw new HttpError(400, `A quote can have at most ${MAX_ITEMS} items.`);
    if (submit && raw.length === 0) throw new HttpError(400, "Add at least one item before submitting.");

    const materials = await shopMaterials(runner, shopId);
    const byId = new Map(materials.map((m) => [m.id, m]));
    const lines: any[] = [];

    for (const it of raw) {
        const proposed = money(it?.proposedRate);
        if (proposed !== null && (proposed <= 0 || proposed > MAX_RATE)) {
            throw new HttpError(400, `Enter a valid rate for "${str(it?.name) || "item"}".`);
        }
        let line: any;
        const qty = money(it?.quantity);
        const quantity = qty !== null && qty >= 0 && qty < 1e9 ? qty : null;
        if (it?.type === "existing") {
            const m = byId.get(String(it.materialId));
            if (!m) throw new HttpError(403, "One of the selected materials does not belong to this shop or is no longer active.");
            if (lines.some((l) => l.material_id === m.id)) throw new HttpError(400, `"${m.name}" is added twice.`);
            const current = money(m.rate);
            line = {
                item_type: "existing", material_id: m.id, name: m.name, code: m.code, unit: m.unit,
                current_rate: current, proposed_rate: proposed, category: m.category, subcategory: m.subcategory,
                brandname: m.brandname, modelnumber: m.modelnumber, technicalspecification: m.technicalspecification,
                // The material's own code wins; the vendor's entry only fills a blank one.
                hsn_code: m.hsn_code || str(it.hsn_code, 50), sac_code: m.sac_code || str(it.sac_code, 50), remarks: str(it.remarks),
                decision: submit && proposed === current ? "not_required" : "pending",
            };
        } else {
            const name = str(it?.name, 250);
            if (!name) throw new HttpError(400, "Every new item needs a name.");
            const brandname = str(it.brandname, 250);
            const clash = findInShop(materials, name, brandname);
            if (clash) throw new HttpError(409, `"${name}" is already in your shop. Select it from your materials instead.`);
            if (lines.some((l) => l.item_type === "new" && sameItem(name, brandname, l.name, l.brandname))) {
                throw new HttpError(400, `"${name}" is added twice.`);
            }
            line = {
                item_type: "new", material_id: null, name, code: null, unit: str(it.unit, 50),
                current_rate: null, proposed_rate: proposed, category: str(it.category, 250),
                subcategory: str(it.subcategory, 250), brandname, modelnumber: str(it.modelnumber, 250),
                technicalspecification: str(it.technicalspecification, 4000),
                hsn_code: str(it.hsn_code, 50), sac_code: str(it.sac_code, 50), remarks: str(it.remarks),
                decision: "pending",
            };
            if (submit && !line.unit) throw new HttpError(400, `Enter a unit for "${name}".`);
        }
        line.quantity = quantity;
        if (submit && line.proposed_rate === null) throw new HttpError(400, `Enter a rate for "${line.name}".`);
        lines.push(line);
    }

    if (submit) {
        if (lines.every((l) => l.decision === "not_required")) {
            throw new HttpError(400, "Nothing to approve. Change at least one rate or add a new item.");
        }
        // Block a second pending request for the same material / new item.
        const pending = await runner.query(
            `SELECT i.material_id, i.name, i.brandname, q.quote_number
         FROM vendor_quote_items i JOIN vendor_quotes q ON q.id = i.quote_id
        WHERE q.shop_id::text = $1 AND q.status = 'submitted' AND i.decision = 'pending' AND q.id::text <> $2`,
            [shopId, quoteId],
        );
        const otherPending = await runner.query(
            `SELECT COALESCE(ms.material_name, mt.name) AS name, ms.brandname
         FROM material_submissions ms LEFT JOIN material_templates mt ON mt.id = ms.template_id
        WHERE ms.shop_id::text = $1 AND ms.approved IS NULL`,
            [shopId],
        );
        for (const l of lines) {
            if (l.decision !== "pending") continue;
            const dup = pending.rows.find((p: any) =>
                l.material_id ? p.material_id === l.material_id : !p.material_id && sameItem(l.name, l.brandname, p.name, p.brandname));
            if (dup) throw new HttpError(409, `"${l.name}" is already waiting for approval in ${dup.quote_number}.`);
            if (!l.material_id && otherPending.rows.some((p: any) => sameItem(l.name, l.brandname, p.name, p.brandname))) {
                throw new HttpError(409, `"${l.name}" is already waiting in Material Approvals.`);
            }
        }
    }
    return lines;
}

const LINE_COLS = [
    "item_type", "material_id", "name", "code", "unit", "current_rate", "proposed_rate", "category",
    "subcategory", "brandname", "modelnumber", "technicalspecification", "hsn_code", "sac_code", "remarks", "decision", "quantity",
];

async function saveQuote(req: Request, quoteId: string | null) {
    await ensureTables();
    const user = req.user!;
    const body = req.body || {};
    const submit = body.submit === true;
    const title = str(body.title, 200);
    if (!title) throw new HttpError(400, "Enter a quote title.");
    const items = Array.isArray(body.items) ? body.items : [];

    const validUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(body.validUntil || "")) ? body.validUntil : null;

    const deliveryDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.deliveryDate || "")) ? body.deliveryDate : null;

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const shop = await ownedShop(client, body.shopId, user.id);
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`vendor-quote:${shop.id}`]);

        const id = quoteId || randomUUID();
        if (quoteId) {
            const cur = await client.query(
                `SELECT status FROM vendor_quotes WHERE id::text = $1 AND vendor_user_id = $2 FOR UPDATE`,
                [quoteId, user.id],
            );
            if (!cur.rows[0]) throw new HttpError(404, "Quote not found.");
            if (cur.rows[0].status !== "draft") {
                // A fully rejected quote may be corrected and resubmitted: nothing pending, nothing approved.
                const decided = await client.query(`SELECT decision FROM vendor_quote_items WHERE quote_id::text = $1`, [quoteId]);
                const d = decided.rows.map((r: any) => r.decision);
                const fullyRejected = d.includes("rejected") && !d.includes("pending") && !d.includes("approved");
                if (!fullyRejected) throw new HttpError(409, "A submitted quote can't be changed.");
                if (!submit) throw new HttpError(409, "Correct the quote and submit it again.");
            }
        }
        const lines = await buildLines(client, shop.id, items, submit, id);
        const status = submit ? "submitted" : "draft";

        if (quoteId) {
            await client.query(
                `UPDATE vendor_quotes SET shop_id = $2, title = $3, notes = $4, status = $5::text, updated_at = now(),
                submitted_at = CASE WHEN $5::text = 'submitted' THEN now() END
          WHERE id::text = $1`,
                [id, shop.id, title, str(body.notes, 2000), status],
            );
            await client.query(`DELETE FROM vendor_quote_items WHERE quote_id::text = $1`, [id]);
        } else {
            const number = `VQ-${new Date().getFullYear()}-${id.slice(0, 8).toUpperCase()}`;
            await client.query(
                `INSERT INTO vendor_quotes (id, quote_number, shop_id, vendor_user_id, vendor_name, title, notes, status, submitted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text, CASE WHEN $8::text = 'submitted' THEN now() END)`,
                [id, number, shop.id, user.id, user.username, title, str(body.notes, 2000), status],
            );
        }
        await client.query(`UPDATE vendor_quotes SET valid_until = $2 WHERE id::text = $1`, [id, validUntil]);
        await client.query(
            `UPDATE vendor_quotes SET delivery_schedule = $2, delivery_date = $3, completion_period = $4, payment_terms = $5
        WHERE id::text = $1`,
            [id, str(body.deliverySchedule, 2000), deliveryDate, str(body.completionPeriod, 200), str(body.paymentTerms, 2000)],
        );
        for (let i = 0; i < lines.length; i++) {
            const values = [randomUUID(), id, i, ...LINE_COLS.map((c) => lines[i][c])];
            await client.query(
                `INSERT INTO vendor_quote_items (id, quote_id, sort_order, ${LINE_COLS.join(", ")})
         VALUES (${values.map((_, n) => `$${n + 1}`).join(",")})`,
                values,
            );
        }
        await client.query("COMMIT");
        return { id, status };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

/** pending | approved | rejected | partially_approved | draft */
function overallStatus(quote: any, items: any[]) {
    if (quote.status === "draft") return "draft";
    if (items.some((i) => i.decision === "pending")) return "pending";
    const approved = items.some((i) => i.decision === "approved");
    const rejected = items.some((i) => i.decision === "rejected");
    return approved && rejected ? "partially_approved" : rejected ? "rejected" : "approved";
}

async function loadQuotes(where: string, params: any[]) {
    const q = await query(
        `SELECT q.*, s.name AS shop_name, u.full_name AS vendor_full_name
       FROM vendor_quotes q
       LEFT JOIN shops s ON s.id = q.shop_id
       LEFT JOIN users u ON u.id::text = q.vendor_user_id
      WHERE ${where}
      ORDER BY COALESCE(q.submitted_at, q.updated_at) DESC
      LIMIT 200`,
        params,
    );
    if (!q.rows.length) return [];
    const items = await query(
        `SELECT i.*, m.rate AS live_rate
       FROM vendor_quote_items i LEFT JOIN materials m ON m.id::text = i.material_id
      WHERE i.quote_id = ANY($1::uuid[]) ORDER BY i.sort_order`,
        [q.rows.map((r: any) => r.id)],
    );
    return q.rows.map((quote: any) => {
        const own = items.rows.filter((i: any) => i.quote_id === quote.id);
        return { ...quote, overall_status: overallStatus(quote, own), items: own };
    });
}

async function approveLine(itemId: string, user: any, confirmRateMoved: boolean) {
    if (!UUID_RE.test(itemId)) throw new HttpError(400, "Invalid item.");
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const found = await client.query(
            `SELECT i.*, q.shop_id::text AS shop_id, q.quote_number, q.status AS quote_status, s.name AS shop_name
         FROM vendor_quote_items i
         JOIN vendor_quotes q ON q.id = i.quote_id
         LEFT JOIN shops s ON s.id = q.shop_id
        WHERE i.id::text = $1 FOR UPDATE OF i`,
            [itemId],
        );
        const line = found.rows[0];
        if (!line || line.quote_status !== "submitted" || line.decision !== "pending") {
            throw new HttpError(409, "This item is no longer pending.");
        }
        if (!line.shop_name) throw new HttpError(409, "The vendor's shop no longer exists.");
        const rate = Number(line.proposed_rate);
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`vendor-quote:${line.shop_id}`]);

        const approver =
            (await client.query(`SELECT full_name FROM users WHERE id::text = $1`, [user.id])).rows[0]?.full_name ||
            user.username;
        const materials = await shopMaterials(client, line.shop_id);
        let materialId: string;

        if (line.item_type === "existing") {
            if (!materials.some((m) => m.id === line.material_id)) {
                throw new HttpError(409, "This material is no longer active in the vendor's shop. Reject the item.");
            }
            const locked = await client.query(`SELECT rate FROM materials WHERE id::text = $1 FOR UPDATE`, [line.material_id]);
            const live = money(locked.rows[0]?.rate);
            if (live !== money(line.current_rate) && !confirmRateMoved) {
                throw new HttpError(409, `The rate of "${line.name}" changed to ${live} after the vendor submitted.`, {
                    code: "RATE_MOVED",
                });
            }
            await client.query(`UPDATE materials SET rate = $2 WHERE id::text = $1`, [line.material_id, rate]);
            materialId = line.material_id;
        } else {
            if (findInShop(materials, line.name, line.brandname)) {
                throw new HttpError(409, `"${line.name}" already exists in this shop. Reject the item to avoid a duplicate.`);
            }
            // Disabled / archived rows are hidden from the list above, but a second copy of
            // them would still be a duplicate once they are restored.
            const hidden = await client.query(
                `SELECT COALESCE(mt.name, m.name) AS name, m.name AS own_name, m.brandname
           FROM materials m LEFT JOIN material_templates mt ON mt.id = m.template_id
          WHERE m.shop_id::text = $1 AND m.approved IS NOT FALSE`,
                [line.shop_id],
            );
            if (findInShop(hidden.rows, line.name, line.brandname)) {
                throw new HttpError(409, `"${line.name}" is in this shop but disabled or archived. Restore that material, or reject this item.`);
            }
            materialId = randomUUID();
            await client.query(
                `INSERT INTO materials
           (id, name, code, rate, shop_id, unit, category, brandname, modelnumber, subcategory,
            technicalspecification, hsn_code, sac_code, approved, source_submission_id,
            approved_by, approved_by_name, approved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,true,$14,$15,$16,NOW())`,
                [materialId, line.name, `VQ-${materialId.slice(0, 8).toUpperCase()}`, rate, line.shop_id, line.unit,
                    line.category, line.brandname, line.modelnumber, line.subcategory, line.technicalspecification,
                    line.hsn_code, line.sac_code, line.id, user.id, approver],
            );
        }

        await client.query(
            `UPDATE vendor_quote_items
          SET decision = 'approved', decided_by = $2, decided_by_name = $3, decided_at = now(), result_material_id = $4
        WHERE id::text = $1`,
            [itemId, user.id, approver, materialId],
        );

        // Label the price-history row written by the existing trigger (best effort).
        try {
            await client.query("SAVEPOINT mph");
            await client.query(
                `UPDATE material_price_history SET changed_by = $2, note = $3
          WHERE id = (SELECT id FROM material_price_history
                       WHERE material_id = $1 AND changed_by IS NULL
                       ORDER BY changed_at DESC, id DESC LIMIT 1)`,
                [materialId, approver, `Vendor quote ${line.quote_number} • Vendor: ${line.shop_name}`],
            );
        } catch {
            await client.query("ROLLBACK TO SAVEPOINT mph");
        }
        await client.query("COMMIT");
        return { materialId };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

async function rejectLines(column: "id" | "quote_id", id: string, user: any, reason: string) {
    const r = await query(
        `UPDATE vendor_quote_items i
        SET decision = 'rejected', reject_reason = $2, decided_by = $3, decided_by_name = $4, decided_at = now()
       FROM vendor_quotes q
      WHERE q.id = i.quote_id AND q.status = 'submitted' AND i.decision = 'pending' AND i.${column}::text = $1
      RETURNING i.id`,
        [id, reason, user.id, user.username],
    );
    if (!r.rows.length) throw new HttpError(409, "Nothing pending to reject.");
    return r.rows.length;
}

export async function registerVendorQuoteRoutes(app: Express) {
    try {
        await ensureTables();
        await ensureMaterialPriceHistory();
    } catch (err: any) {
        console.error("[vendor-quotes] setup failed, will retry on first use:", err?.message || err);
    }

    const vendor = [authMiddleware, requireRole(VENDOR)];
    const approver = [authMiddleware, requireRole(...APPROVERS)];
    const route = (fallback: string, fn: (req: Request) => Promise<any>) => async (req: Request, res: Response) => {
        try {
            await ensureTables();
            res.json(await fn(req));
        } catch (err) {
            fail(res, err, fallback);
        }
    };

    // ---------- Vendor ----------
    app.get("/api/vendor-quotes/shops", ...vendor, route("Failed to load shops", async (req) => ({
        shops: (await query(
            `SELECT id::text AS id, name FROM shops
        WHERE owner_id::text = $1 AND approved IS TRUE AND COALESCE(disabled, false) = false ORDER BY name`,
            [req.user!.id],
        )).rows,
    })));

    app.get("/api/vendor-quotes/catalog", ...vendor, route("Failed to load materials", async (req) => {
        const shop = await ownedShop(db, req.query.shopId, req.user!.id);
        return { materials: await shopMaterials(db, shop.id) };
    }));

    app.get("/api/vendor-quotes", ...vendor, route("Failed to load quotes", async (req) => ({
        quotes: await loadQuotes("q.vendor_user_id = $1", [req.user!.id]),
    })));

    app.post("/api/vendor-quotes", ...vendor, route("Failed to save quote", (req) => saveQuote(req, null)));

    app.put("/api/vendor-quotes/:id", ...vendor, route("Failed to save quote", (req) => {
        if (!UUID_RE.test(req.params.id)) throw new HttpError(404, "Quote not found.");
        return saveQuote(req, req.params.id);
    }));

    app.delete("/api/vendor-quotes/:id", ...vendor, route("Failed to delete draft", async (req) => {
        const r = await query(
            `DELETE FROM vendor_quotes WHERE id::text = $1 AND vendor_user_id = $2 AND status = 'draft' RETURNING id`,
            [req.params.id, req.user!.id],
        );
        if (!r.rows[0]) throw new HttpError(404, "Draft not found.");
        return { ok: true };
    }));

    // ---------- Generate BOM (read-only) ----------
    const bomUser = [authMiddleware, requireRole(...APPROVERS, "pre_sales", "product_manager")];
    app.get("/api/bom-vendor-quotes", ...bomUser, route("Failed to load vendor quotes", async () => ({
        quotes: await loadQuotes("q.status = 'submitted'", []),
    })));

    // ---------- Approver ----------
    app.get("/api/vendor-quote-approvals", ...approver, route("Failed to load quote approvals", async () => ({
        quotes: await loadQuotes("q.status = 'submitted'", []),
    })));

    app.get("/api/vendor-quote-approvals/pending-count", ...approver, route("Failed to count", async () => ({
        count: Number((await query(
            `SELECT COUNT(DISTINCT q.id) AS n FROM vendor_quotes q JOIN vendor_quote_items i ON i.quote_id = q.id
        WHERE q.status = 'submitted' AND i.decision = 'pending'`,
        )).rows[0].n),
    })));

    app.post("/api/vendor-quote-approvals/items/:itemId/approve", ...approver,
        route("Failed to approve item", (req) =>
            approveLine(req.params.itemId, req.user, req.body?.confirmRateMoved === true)));

    app.post("/api/vendor-quote-approvals/items/:itemId/reject", ...approver,
        route("Failed to reject item", async (req) => {
            const reason = str(req.body?.reason, 1000);
            if (!reason) throw new HttpError(400, "Enter a rejection reason.");
            return { rejected: await rejectLines("id", req.params.itemId, req.user, reason) };
        }));

    app.post("/api/vendor-quote-approvals/:quoteId/approve-all", ...approver,
        route("Failed to approve quote", async (req) => {
            if (!UUID_RE.test(req.params.quoteId)) throw new HttpError(404, "Quote not found.");
            const pending = await query(
                `SELECT id::text AS id, name FROM vendor_quote_items WHERE quote_id::text = $1 AND decision = 'pending'
          ORDER BY sort_order`,
                [req.params.quoteId],
            );
            let approved = 0;
            const failed: string[] = [];
            for (const line of pending.rows) {
                try {
                    await approveLine(line.id, req.user, false);
                    approved++;
                } catch (err: any) {
                    if (!(err instanceof HttpError)) console.error("[vendor-quotes] approve-all:", err?.message || err);
                    failed.push(err instanceof HttpError ? err.message : `Could not approve "${line.name}".`);
                }
            }
            return { approved, failed };
        }));

    app.post("/api/vendor-quote-approvals/:quoteId/reject-all", ...approver,
        route("Failed to reject quote", async (req) => {
            const reason = str(req.body?.reason, 1000);
            if (!reason) throw new HttpError(400, "Enter a rejection reason.");
            return { rejected: await rejectLines("quote_id", req.params.quoteId, req.user, reason) };
        }));

    console.log("[vendor-quotes] routes registered");
}