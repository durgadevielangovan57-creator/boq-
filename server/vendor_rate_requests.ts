import type { Express, Request, Response } from "express";
import crypto from "crypto";
import { pool, query } from "./db/client";
import { authMiddleware, requireRoleOrPermission } from "./middleware";
import { ensureMaterialPriceHistory } from "./material_price_history";
import { sendMaterialRateChangeEmail } from "./email";

/**
 * =====================================================================
 * VENDOR-WISE MATERIAL RATE UPDATE VIA SHAREABLE LINK
 * (new, isolated, additive module — nothing existing is modified)
 * ---------------------------------------------------------------------
 * Flow
 *   1. Admin / Purchase team picks a vendor (= shop) and either all of its
 *      materials or a selection  ->  POST /links  -> unique no-login link.
 *   2. Vendor opens  /vendor-rates/:token  (public page, no app access) and
 *      sees the selected materials with their current rate + an input for the
 *      proposed new rate  ->  POST /api/public/vendor-rates/:token/submit.
 *      A submission ONLY stores a proposal. It never touches `materials`.
 *   3. Admin / Purchase team review the proposals and click "Update"
 *      ->  POST /:id/approve. Only then is materials.rate changed.
 *   4. History: the existing DB trigger on `materials` writes old rate / new
 *      rate / shop (vendor) / date into the EXISTING `material_price_history`
 *      table (so the existing price-history dialog shows it). The proposal
 *      row additionally keeps vendor, old rate, new rate, reviewer and date.
 *
 * Storage: ONE new table, `vendor_rate_requests` (one row per link+material).
 * Everything else (materials, shops, material_price_history) is reused.
 * =====================================================================
 */

const REVIEW_ROLES = ["admin", "software_team", "purchase_team"];

// Other roles get in through Roles & Permissions ticks
const canManageRates = requireRoleOrPermission(REVIEW_ROLES, "manage_materials");
const canApproveRates = requireRoleOrPermission(REVIEW_ROLES, "material_approvals");
const MAX_MATERIALS_PER_LINK = 2000;
const DEFAULT_LINK_DAYS = 14;
const MAX_LINK_DAYS = 90;
const MAX_RATE = 1_000_000_000;

let ensured: Promise<void> | null = null;

export function ensureVendorRateRequests(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        try {
            await query(`
                CREATE TABLE IF NOT EXISTS vendor_rate_requests (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    token TEXT NOT NULL,
                    shop_id TEXT NOT NULL,
                    shop_name TEXT,
                    material_id TEXT NOT NULL,
                    material_name TEXT,
                    material_code TEXT,
                    unit TEXT,
                    category TEXT,
                    base_rate NUMERIC(15,2),
                    submitted_base_rate NUMERIC(15,2),
                    proposed_rate NUMERIC(15,2),
                    status TEXT NOT NULL DEFAULT 'pending',
                    vendor_name TEXT,
                    vendor_note TEXT,
                    created_by TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    expires_at TIMESTAMPTZ,
                    submitted_at TIMESTAMPTZ,
                    reviewed_by TEXT,
                    reviewed_at TIMESTAMPTZ,
                    old_rate NUMERIC(15,2),
                    review_note TEXT,
                    UNIQUE (token, material_id)
                )
            `);
            await query(`CREATE INDEX IF NOT EXISTS idx_vrr_token ON vendor_rate_requests(token)`);
            await query(`CREATE INDEX IF NOT EXISTS idx_vrr_status ON vendor_rate_requests(status, submitted_at DESC)`);
            await query(`CREATE INDEX IF NOT EXISTS idx_vrr_shop ON vendor_rate_requests(shop_id)`);
        } catch (err) {
            ensured = null; // retry next time
            console.error("[vendor-rate-requests] setup failed:", err);
            throw err;
        }
    })();
    return ensured;
}

// Same "live material" definition the Material Price Validity panel uses.
const LIVE_MATERIAL_SQL = `
    m.approved IS TRUE
    AND COALESCE(m.disabled, false) = false
    AND NOT EXISTS (
        SELECT 1 FROM archive_records ar
        WHERE ar.module = 'materials' AND ar.origin_id = m.id::text
          AND ar.status IN ('archived', 'trashed')
    )`;

function userName(req: Request): string {
    const u = (req as any).user;
    return u?.username || u?.name || "Unknown";
}

function parseRate(v: unknown): number | null {
    if (v === null || v === undefined) return null;
    const s = String(v).replace(/[₹,\s]/g, "");
    if (s === "") return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_RATE) return null;
    return Math.round(n * 100) / 100;
}

function isToken(t: string): boolean {
    return /^[a-f0-9]{48}$/.test(t);
}

// very small in-memory limiter for the public endpoints (per IP + token)
const hits = new Map<string, { n: number; reset: number }>();
function limited(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) {
        hits.set(key, { n: 1, reset: now + windowMs });
        if (hits.size > 5000) hits.forEach((v, k) => { if (v.reset < now) hits.delete(k); });
        return false;
    }
    h.n += 1;
    return h.n > max;
}

export async function registerVendorRateRequestRoutes(app: Express) {
    try {
        await ensureVendorRateRequests();
    } catch {
        /* retried lazily by each handler */
    }
    const base = "/api/vendor-rate-requests";

    // ---------------------------------------------------------------
    // ADMIN / PURCHASE: vendor + material pickers
    // ---------------------------------------------------------------
    app.get(`${base}/vendors`, authMiddleware, canManageRates, async (req: Request, res: Response) => {
        try {
            const search = String(req.query.search || "").trim();
            const params: any[] = [];
            let where = "";
            if (search) {
                params.push(`%${search}%`);
                where = `AND s.name ILIKE $1`;
            }
            const out = await query(
                `SELECT s.id::text AS id, s.name, COUNT(m.id)::int AS material_count
                 FROM shops s
                 JOIN materials m ON m.shop_id = s.id
                 WHERE s.approved IS NOT FALSE AND ${LIVE_MATERIAL_SQL} ${where}
                 GROUP BY s.id, s.name
                 ORDER BY s.name ASC
                 LIMIT 500`,
                params,
            );
            res.json({ vendors: out.rows });
        } catch (err) {
            console.error("[vendor-rate-requests] vendors error:", err);
            res.status(500).json({ message: "Could not load vendors" });
        }
    });

    app.get(`${base}/vendors/:shopId/materials`, authMiddleware, canManageRates, async (req: Request, res: Response) => {
        try {
            await ensureMaterialPriceHistory();
            const search = String(req.query.search || "").trim();
            const params: any[] = [String(req.params.shopId)];
            let where = "";
            if (search) {
                params.push(`%${search}%`);
                where = `AND (m.name ILIKE $2 OR m.code ILIKE $2 OR m.category ILIKE $2)`;
            }
            const out = await query(
                `SELECT m.id::text AS id, m.name, m.code, m.unit, m.category, m.rate::numeric AS rate,
                        COALESCE(st.last_changed_at, m.created_at) AS last_updated
                 FROM materials m
                 LEFT JOIN material_price_state st ON st.material_id = m.id::text
                 WHERE m.shop_id::text = $1 AND ${LIVE_MATERIAL_SQL} ${where}
                 ORDER BY m.name ASC
                 LIMIT ${MAX_MATERIALS_PER_LINK}`,
                params,
            );
            res.json({ materials: out.rows });
        } catch (err) {
            console.error("[vendor-rate-requests] materials error:", err);
            res.status(500).json({ message: "Could not load materials" });
        }
    });

    // ---------------------------------------------------------------
    // ADMIN / PURCHASE: generate the shareable link
    // ---------------------------------------------------------------
    app.post(`${base}/links`, authMiddleware, canManageRates, async (req: Request, res: Response) => {
        try {
            await ensureVendorRateRequests();
            const shopId = String(req.body?.shop_id || "").trim();
            const mode = req.body?.mode === "selected" ? "selected" : "all";
            const ids: string[] = Array.isArray(req.body?.material_ids)
                ? Array.from(new Set<string>(req.body.material_ids.map((x: any) => String(x)))).slice(0, MAX_MATERIALS_PER_LINK)
                : [];
            if (!shopId) return res.status(400).json({ message: "Select a vendor" });
            if (mode === "selected" && ids.length === 0) return res.status(400).json({ message: "Select at least one material" });

            const days = Math.min(Math.max(parseInt(String(req.body?.expires_in_days ?? DEFAULT_LINK_DAYS), 10) || DEFAULT_LINK_DAYS, 1), MAX_LINK_DAYS);
            const token = crypto.randomBytes(24).toString("hex");
            const params: any[] = [token, shopId, userName(req), days];
            let idFilter = "";
            if (mode === "selected") {
                params.push(ids);
                idFilter = `AND m.id::text = ANY($5::text[])`;
            }
            const ins = await query(
                `INSERT INTO vendor_rate_requests
                    (token, shop_id, shop_name, material_id, material_name, material_code, unit, category, base_rate, created_by, expires_at)
                 SELECT $1, m.shop_id::text, s.name, m.id::text, m.name, m.code, m.unit, m.category, m.rate::numeric, $3,
                        now() + ($4::int * interval '1 day')
                 FROM materials m
                 LEFT JOIN shops s ON s.id = m.shop_id
                 WHERE m.shop_id::text = $2 AND ${LIVE_MATERIAL_SQL} ${idFilter}
                 ORDER BY m.name ASC
                 LIMIT ${MAX_MATERIALS_PER_LINK}`,
                params,
            );
            if (!ins.rowCount) return res.status(400).json({ message: "No eligible materials found for this vendor" });
            const meta = await query(`SELECT shop_name, expires_at FROM vendor_rate_requests WHERE token = $1 LIMIT 1`, [token]);
            res.json({
                token,
                path: `/vendor-rates/${token}`,
                shop_name: meta.rows[0]?.shop_name || null,
                expires_at: meta.rows[0]?.expires_at || null,
                material_count: ins.rowCount,
            });
        } catch (err) {
            console.error("[vendor-rate-requests] create link error:", err);
            res.status(500).json({ message: "Could not generate link" });
        }
    });

    // links created so far (one row per link)
    app.get(`${base}/links`, authMiddleware, canManageRates, async (_req: Request, res: Response) => {
        try {
            await ensureVendorRateRequests();
            const out = await query(
                `SELECT token, MAX(shop_id) AS shop_id, MAX(shop_name) AS shop_name, MAX(created_by) AS created_by,
                        MIN(created_at) AS created_at, MAX(expires_at) AS expires_at,
                        COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                        COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted,
                        COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
                        COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
                        COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
                 FROM vendor_rate_requests
                 GROUP BY token
                 ORDER BY MIN(created_at) DESC
                 LIMIT 200`,
            );
            res.json({ links: out.rows });
        } catch (err) {
            console.error("[vendor-rate-requests] list links error:", err);
            res.status(500).json({ message: "Could not load links" });
        }
    });

    // deactivate a link (only rows not yet decided)
    app.post(`${base}/links/:token/cancel`, authMiddleware, canManageRates, async (req: Request, res: Response) => {
        try {
            const token = String(req.params.token);
            if (!isToken(token)) return res.status(404).json({ message: "Link not found" });
            const r = await query(
                `UPDATE vendor_rate_requests SET status = 'cancelled', reviewed_by = $2, reviewed_at = now()
                 WHERE token = $1 AND status IN ('pending', 'submitted')`,
                [token, userName(req)],
            );
            res.json({ ok: true, cancelled: r.rowCount });
        } catch (err) {
            console.error("[vendor-rate-requests] cancel error:", err);
            res.status(500).json({ message: "Could not deactivate link" });
        }
    });

    // ---------------------------------------------------------------
    // ADMIN / PURCHASE: review dashboard data
    // ---------------------------------------------------------------
    app.get(`${base}/proposals`, authMiddleware, canManageRates, async (req: Request, res: Response) => {
        try {
            await ensureVendorRateRequests();
            const view = String(req.query.view || "pending"); // pending | history
            const statuses = view === "history" ? ["approved", "rejected"] : ["submitted"];
            const shopId = String(req.query.shop_id || "").trim();
            const params: any[] = [statuses];
            let where = "";
            if (shopId) {
                params.push(shopId);
                where = `AND r.shop_id = $2`;
            }
            const out = await query(
                `SELECT r.id, r.token, r.shop_id, r.shop_name, r.vendor_name, r.vendor_note, r.material_id,
                        r.material_name, r.material_code, r.unit, r.status,
                        r.submitted_base_rate, r.proposed_rate, r.submitted_at,
                        r.reviewed_by, r.reviewed_at, r.old_rate, r.review_note,
                        m.rate::numeric AS current_rate
                 FROM vendor_rate_requests r
                 LEFT JOIN materials m ON m.id::text = r.material_id
                 WHERE r.status = ANY($1::text[]) ${where}
                 ORDER BY ${view === "history" ? "r.reviewed_at DESC NULLS LAST" : "r.submitted_at DESC NULLS LAST, r.material_name ASC"}
                 LIMIT 500`,
                params,
            );
            const pendingCount = await query(`SELECT COUNT(*)::int AS n FROM vendor_rate_requests WHERE status = 'submitted'`);
            res.json({ items: out.rows, pending_count: pendingCount.rows[0]?.n ?? 0 });
        } catch (err) {
            console.error("[vendor-rate-requests] proposals error:", err);
            res.status(500).json({ message: "Could not load proposals" });
        }
    });

    app.get(`${base}/pending-count`, authMiddleware, canManageRates, async (_req: Request, res: Response) => {
        try {
            await ensureVendorRateRequests();
            const r = await query(`SELECT COUNT(*)::int AS n FROM vendor_rate_requests WHERE status = 'submitted'`);
            res.json({ pending_count: r.rows[0]?.n ?? 0 });
        } catch {
            res.json({ pending_count: 0 });
        }
    });

    // ---------------------------------------------------------------
    // APPROVE ("Update"): the ONLY place that changes materials.rate
    // ---------------------------------------------------------------
    async function approveOne(id: string, expectedRate: unknown, confirmStale: boolean, reviewer: string, reviewerRole?: string) {
        await ensureMaterialPriceHistory();
        const client = await pool.connect();
        let result: any;
        try {
            await client.query("BEGIN");
            // lock the proposal row and re-check its state
            const pr = await client.query(`SELECT * FROM vendor_rate_requests WHERE id = $1 FOR UPDATE`, [id]);
            const p = pr.rows[0];
            if (!p) { await client.query("ROLLBACK"); return { code: 404, message: "Proposal not found" }; }
            if (p.status !== "submitted") { await client.query("ROLLBACK"); return { code: 409, message: `Already ${p.status}` }; }
            const proposed = Number(p.proposed_rate);
            if (!Number.isFinite(proposed) || proposed <= 0) { await client.query("ROLLBACK"); return { code: 400, message: "Invalid proposed rate" }; }
            if (expectedRate !== undefined && expectedRate !== null && Math.abs(Number(expectedRate) - proposed) > 0.004) {
                await client.query("ROLLBACK");
                return { code: 409, message: "The vendor changed this proposal. Refresh and review again." };
            }

            const mr = await client.query(`SELECT id, name, code, category, rate::numeric AS rate FROM materials WHERE id::text = $1 FOR UPDATE`, [p.material_id]);
            const m = mr.rows[0];
            if (!m) { await client.query("ROLLBACK"); return { code: 404, message: "Material no longer exists" }; }
            const live = m.rate === null ? null : Number(m.rate);
            const submittedBase = p.submitted_base_rate === null ? null : Number(p.submitted_base_rate);
            const stale = live !== null && submittedBase !== null && Math.abs(live - submittedBase) > 0.004;
            if (stale && !confirmStale) {
                await client.query("ROLLBACK");
                return { code: 409, stale: true, live_rate: live, message: `The material's rate changed to ₹${live} after the vendor submitted. Confirm to overwrite.` };
            }

            // the single write to the material: rate only (DB trigger logs history)
            await client.query(`UPDATE materials SET rate = $2 WHERE id::text = $1`, [p.material_id, proposed]);
            // attribute the history row the trigger just wrote (allowed by its guard)
            await client.query(
                `UPDATE material_price_history SET changed_by = $2
                 WHERE id = (SELECT id FROM material_price_history
                             WHERE material_id = $1 AND changed_by IS NULL
                             ORDER BY changed_at DESC LIMIT 1)`,
                [p.material_id, `${reviewer} (vendor rate link: ${p.vendor_name || p.shop_name || "vendor"})`],
            );
            await client.query(
                `UPDATE vendor_rate_requests
                 SET status = 'approved', reviewed_by = $2, reviewed_at = now(), old_rate = $3
                 WHERE id = $1`,
                [id, reviewer, live],
            );
            await client.query("COMMIT");
            result = { code: 200, material: m, oldRate: live, newRate: proposed, p };
        } catch (err) {
            try { await client.query("ROLLBACK"); } catch { /* ignore */ }
            throw err;
        } finally {
            client.release();
        }

        // Same admin e-mail the existing rate-edit flow sends (fire-and-forget).
        (async () => {
            try {
                if (result.oldRate === null || Math.abs(result.oldRate - result.newRate) <= 0.001) return;
                const adminRes = await query(`SELECT username FROM users WHERE role IN ('admin', 'software_team') AND approved = 'approved'`);
                const emails: string[] = adminRes.rows.map((r: any) => r.username).filter((e: string) => e && e.includes("@"));
                if (process.env.ADMIN_EMAIL && !emails.includes(process.env.ADMIN_EMAIL)) emails.push(process.env.ADMIN_EMAIL);
                if (!emails.length) return;
                await sendMaterialRateChangeEmail(emails, {
                    materialName: result.material.name,
                    materialCode: result.material.code,
                    category: result.material.category,
                    oldRate: result.oldRate,
                    newRate: result.newRate,
                    changedBy: `${reviewer} (vendor-submitted rate)`,
                    changedByRole: reviewerRole,
                    shopName: result.p.shop_name,
                    materialId: String(result.p.material_id),
                });
            } catch (e) {
                console.warn("[vendor-rate-requests] notification failed:", (e as any)?.message);
            }
        })();
        return { code: 200, old_rate: result.oldRate, new_rate: result.newRate };
    }

    app.post(`${base}/:id/approve`, authMiddleware, canApproveRates, async (req: Request, res: Response) => {
        try {
            const r = await approveOne(String(req.params.id), req.body?.expected_rate, !!req.body?.confirm_stale, userName(req), (req as any).user?.role);
            const { code, ...rest } = r as any;
            res.status(code).json(code === 200 ? { ok: true, ...rest } : rest);
        } catch (err) {
            console.error("[vendor-rate-requests] approve error:", err);
            res.status(500).json({ message: "Could not update the rate" });
        }
    });

    app.post(`${base}/approve-bulk`, authMiddleware, canApproveRates, async (req: Request, res: Response) => {
        try {
            const items: { id: string; expected_rate?: number }[] = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
            if (!items.length) return res.status(400).json({ message: "Nothing selected" });
            const results: any[] = [];
            for (const it of items) {
                try {
                    // bulk never overwrites a rate that moved since submission; those are reported back
                    const r: any = await approveOne(String(it.id), it.expected_rate, false, userName(req), (req as any).user?.role);
                    results.push({ id: it.id, ok: r.code === 200, message: r.message, stale: !!r.stale });
                } catch (e) {
                    results.push({ id: it.id, ok: false, message: "error" });
                }
            }
            res.json({ results, updated: results.filter((r) => r.ok).length });
        } catch (err) {
            console.error("[vendor-rate-requests] bulk approve error:", err);
            res.status(500).json({ message: "Could not update rates" });
        }
    });

    app.post(`${base}/:id/reject`, authMiddleware, canApproveRates, async (req: Request, res: Response) => {
        try {
            const note = req.body?.note ? String(req.body.note).slice(0, 500) : null;
            const r = await query(
                `UPDATE vendor_rate_requests SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3
                 WHERE id = $1 AND status = 'submitted' RETURNING id`,
                [String(req.params.id), userName(req), note],
            );
            if (!r.rows[0]) return res.status(409).json({ message: "Proposal is no longer pending" });
            res.json({ ok: true });
        } catch (err) {
            console.error("[vendor-rate-requests] reject error:", err);
            res.status(500).json({ message: "Could not reject proposal" });
        }
    });

    // ---------------------------------------------------------------
    // PUBLIC (no login): the vendor's page
    // ---------------------------------------------------------------
    app.get("/api/public/vendor-rates/:token", async (req: Request, res: Response) => {
        try {
            const token = String(req.params.token);
            if (!isToken(token)) return res.status(404).json({ message: "This link is invalid." });
            if (limited(`g:${req.ip}`, 120, 60_000)) return res.status(429).json({ message: "Too many requests. Please try again shortly." });
            await ensureVendorRateRequests();
            const out = await query(
                `SELECT r.id, r.material_name, r.material_code, r.unit, r.category, r.status, r.proposed_rate,
                        r.shop_name, r.vendor_name, r.vendor_note, r.expires_at,
                        COALESCE(m.rate::numeric, r.base_rate) AS current_rate
                 FROM vendor_rate_requests r
                 LEFT JOIN materials m ON m.id::text = r.material_id
                 WHERE r.token = $1
                 ORDER BY r.material_name ASC`,
                [token],
            );
            if (!out.rows.length) return res.status(404).json({ message: "This link is invalid." });
            const first = out.rows[0];
            const expired = first.expires_at && new Date(first.expires_at).getTime() < Date.now();
            const open = out.rows.some((r: any) => r.status === "pending" || r.status === "submitted");
            res.json({
                shop_name: first.shop_name,
                vendor_name: out.rows.find((r: any) => r.vendor_name)?.vendor_name || "",
                vendor_note: out.rows.find((r: any) => r.vendor_note)?.vendor_note || "",
                expires_at: first.expires_at,
                expired: !!expired,
                closed: !open,
                items: out.rows.map((r: any) => ({
                    id: r.id,
                    material_name: r.material_name,
                    material_code: r.material_code,
                    unit: r.unit,
                    category: r.category,
                    current_rate: r.current_rate,
                    proposed_rate: r.proposed_rate,
                    status: r.status,
                })),
            });
        } catch (err) {
            console.error("[vendor-rate-requests] public get error:", err);
            res.status(500).json({ message: "Something went wrong. Please try again." });
        }
    });

    app.post("/api/public/vendor-rates/:token/submit", async (req: Request, res: Response) => {
        try {
            const token = String(req.params.token);
            if (!isToken(token)) return res.status(404).json({ message: "This link is invalid." });
            if (limited(`p:${req.ip}:${token}`, 20, 10 * 60_000)) return res.status(429).json({ message: "Too many attempts. Please try again later." });
            await ensureVendorRateRequests();

            const vendorName = String(req.body?.vendor_name || "").trim().slice(0, 150);
            const note = String(req.body?.note || "").trim().slice(0, 500);
            const rates: { id: string; rate: unknown }[] = Array.isArray(req.body?.rates) ? req.body.rates.slice(0, MAX_MATERIALS_PER_LINK) : [];
            if (!vendorName) return res.status(400).json({ message: "Please enter your name or company name." });
            if (!rates.length) return res.status(400).json({ message: "Enter at least one new rate." });

            const link = await query(`SELECT MAX(expires_at) AS expires_at FROM vendor_rate_requests WHERE token = $1`, [token]);
            if (!link.rows[0] || !link.rows[0].expires_at) return res.status(404).json({ message: "This link is invalid." });
            if (new Date(link.rows[0].expires_at).getTime() < Date.now()) return res.status(410).json({ message: "This link has expired. Please ask for a new one." });

            let saved = 0;
            const rejected: string[] = [];
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                for (const r of rates) {
                    const rate = parseRate(r?.rate);
                    if (rate === null) { rejected.push(String(r?.id)); continue; }
                    // Only rows of THIS link that are still open; never touches `materials`.
                    const u = await client.query(
                        `UPDATE vendor_rate_requests r
                         SET proposed_rate = $3, status = 'submitted', submitted_at = now(),
                             vendor_name = $4, vendor_note = $5,
                             submitted_base_rate = COALESCE((SELECT m.rate::numeric FROM materials m WHERE m.id::text = r.material_id), r.base_rate)
                         WHERE r.id::text = $1 AND r.token = $2 AND r.status IN ('pending', 'submitted')`,
                        [String(r.id), token, rate, vendorName, note || null],
                    );
                    if (u.rowCount) saved += 1; else rejected.push(String(r?.id));
                }
                if (!saved) { await client.query("ROLLBACK"); return res.status(400).json({ message: "No valid rates to submit. Rates must be numbers greater than 0.", rejected }); }
                await client.query("COMMIT");
            } catch (e) {
                try { await client.query("ROLLBACK"); } catch { /* ignore */ }
                throw e;
            } finally {
                client.release();
            }
            res.json({ ok: true, saved, skipped: rejected.length });
        } catch (err) {
            console.error("[vendor-rate-requests] public submit error:", err);
            res.status(500).json({ message: "Could not submit. Please try again." });
        }
    });
}