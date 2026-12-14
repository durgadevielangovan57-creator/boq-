import type { Express, Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { ensureMaterialPriceHistory } from "./material_price_history";

/**
 * =====================================================================
 * "SAME PRICE" CONFIRMATION WITH APPROVAL (additive / isolated)
 * ---------------------------------------------------------------------
 * A material's rate is older than 90 days but the price has NOT changed.
 * Instead of editing the rate, a user sends a "same price" request. It is
 * stored as a row in the EXISTING material_submissions table with
 * source = 'same_price', so it shows up in the EXISTING Material Approvals
 * page (no new page).
 *
 *   POST /api/material-prices/:id/same-price-request   create request
 *   GET  /api/material-prices/same-price-pending       ids waiting for approval
 *
 * The existing  POST /api/material-submissions/:id/approve  and  /reject
 * handlers would treat every row as a NEW catalog material, so this module
 * registers two tiny pass-through interceptors BEFORE them. They act ONLY
 * when the row's source is 'same_price'; for every other row they call
 * next() and the existing handlers run exactly as before.
 *
 * On approval (nothing else is touched - the material rate is unchanged):
 *   - material_submissions: approved = true, approved_by(_name), approved_at = now
 *   - material_price_history: one 'confirmed' row dated now (restarts the
 *     90 days), changed_by = who requested, note = requested/approved details
 * =====================================================================
 */

const SOURCE = "same_price";
const APPROVER_ROLES = ["admin", "software_team", "purchase_team", "finance_team"];

let ensured: Promise<void> | null = null;
function ensureColumns(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        try {
            await query(`ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS requested_by_name TEXT`);
        } catch (e: any) {
            ensured = null;
            console.error("[same-price] column setup failed:", e?.message);
        }
    })();
    return ensured;
}

const who = (req: Request): string => {
    const u = (req as any).user;
    return u?.fullName || u?.username || u?.name || "Unknown";
};

export async function registerMaterialSamePriceRoutes(app: Express) {
    await ensureColumns();
    await ensureMaterialPriceHistory();

    // ---- pending ids (so the dashboard can show "Pending approval") -------
    app.get("/api/material-prices/same-price-pending", authMiddleware, async (_req: Request, res: Response) => {
        try {
            const r = await query(
                `SELECT id::text AS submission_id, previous_material_id AS material_id, requested_by_name, submitted_at
                 FROM material_submissions
                 WHERE source = $1 AND approved IS NULL`,
                [SOURCE],
            );
            res.json({ items: r.rows });
        } catch (err) {
            console.error("[same-price] pending error:", err);
            res.status(500).json({ message: "error" });
        }
    });

    // ---- create a request ----------------------------------------------
    app.post(
        "/api/material-prices/:id/same-price-request",
        authMiddleware,
        requireRole("admin", "software_team", "purchase_team"),
        async (req: Request, res: Response) => {
            try {
                await ensureColumns();
                const materialId = String(req.params.id);
                const m = await query(
                    `SELECT m.id::text AS id, m.name, m.rate, m.unit, m.category, m.shop_id, s.name AS shop_name
                     FROM materials m LEFT JOIN shops s ON s.id = m.shop_id
                     WHERE m.id::text = $1`,
                    [materialId],
                );
                const mat = m.rows[0];
                if (!mat) return res.status(404).json({ message: "Material not found" });

                const dup = await query(
                    `SELECT 1 FROM material_submissions WHERE source = $1 AND approved IS NULL AND previous_material_id = $2 LIMIT 1`,
                    [SOURCE, materialId],
                );
                if (dup.rows.length) return res.status(409).json({ message: "A same-price request for this material is already waiting for approval." });

                const user = (req as any).user;
                await query(
                    `INSERT INTO material_submissions
                       (id, shop_id, rate, unit, category, submitted_by, submitted_at, approved,
                        source, previous_material_id, material_name, requested_shop_name, previous_rate, requested_by_name)
                     VALUES ($1,$2,$3,$4,$5,$6,NOW(),NULL,$7,$8,$9,$10,$3,$11)`,
                    [randomUUID(), mat.shop_id, mat.rate, mat.unit, mat.category, user?.id ?? null, SOURCE, materialId, mat.name, mat.shop_name, who(req)],
                );
                res.json({ ok: true });
            } catch (err) {
                console.error("[same-price] request error:", err);
                res.status(500).json({ message: "Could not create the same-price request" });
            }
        },
    );

    // ---- interceptor: approve (only for same_price rows) -------------------
    app.post(
        "/api/material-submissions/:id/approve",
        authMiddleware,
        async (req: Request, res: Response, next: NextFunction) => {
            let row: any;
            try {
                const r = await query(`SELECT * FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
                row = r.rows[0];
            } catch {
                return next();
            }
            if (!row || row.source !== SOURCE) return next(); // existing handler runs untouched

            try {
                const user = (req as any).user;
                if (!APPROVER_ROLES.includes(user?.role)) return res.status(403).json({ message: "Forbidden" });
                if (user?.role !== "admin" && row.submitted_by && String(row.submitted_by) === String(user?.id)) {
                    return res.status(403).json({ message: "You cannot approve your own same-price request." });
                }
                if (row.approved === true) return res.status(400).json({ message: "This request has already been approved." });

                const mr = await query(
                    `SELECT m.id::text AS id, m.name, m.code, m.rate, m.shop_id::text AS shop_id, s.name AS shop_name
                     FROM materials m LEFT JOIN shops s ON s.id = m.shop_id WHERE m.id::text = $1`,
                    [row.previous_material_id],
                );
                const mat = mr.rows[0];
                if (!mat) return res.status(404).json({ message: "Material no longer exists" });
                if (Math.abs(Number(mat.rate) - Number(row.previous_rate)) >= 0.005) {
                    return res.status(409).json({ message: "The material's rate changed after this request was made. Reject it and raise a new request." });
                }

                const approver = who(req);
                const upd = await query(
                    `UPDATE material_submissions
                        SET approved = true, approved_by = $2, approved_by_name = $3, approved_at = NOW()
                      WHERE id::text = $1 AND approved IS NULL
                      RETURNING *`,
                    [String(req.params.id), user?.id ?? null, approver],
                );
                if (!upd.rows[0]) return res.status(400).json({ message: "This request is no longer pending." });

                try {
                    const requestedAt = new Date(row.submitted_at).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
                    await query(
                        `INSERT INTO material_price_history
                            (material_id, material_name, material_code, shop_id, shop_name, previous_rate, new_rate, changed_by, source, note)
                         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,'confirmed',$8)`,
                        [
                            mat.id, mat.name, mat.code, mat.shop_id, mat.shop_name, mat.rate,
                            row.requested_by_name || "Unknown",
                            `Same price confirmed. Requested by ${row.requested_by_name || "Unknown"} on ${requestedAt}; approved by ${approver}.`,
                        ],
                    );
                } catch (histErr) {
                    // keep the request pending rather than approving without a record
                    await query(`UPDATE material_submissions SET approved = NULL, approved_by = NULL, approved_by_name = NULL, approved_at = NULL WHERE id::text = $1`, [String(req.params.id)]);
                    throw histErr;
                }
                res.json({ submission: upd.rows[0], same_price: true });
            } catch (err) {
                console.error("[same-price] approve error:", err);
                res.status(500).json({ message: "failed to approve same-price request" });
            }
        },
    );

    // ---- interceptor: reject (only for same_price rows) --------------------
    app.post(
        "/api/material-submissions/:id/reject",
        authMiddleware,
        async (req: Request, res: Response, next: NextFunction) => {
            let row: any;
            try {
                const r = await query(`SELECT source, approved FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
                row = r.rows[0];
            } catch {
                return next();
            }
            if (!row || row.source !== SOURCE) return next();

            try {
                const user = (req as any).user;
                if (!APPROVER_ROLES.includes(user?.role)) return res.status(403).json({ message: "Forbidden" });
                const reason = `${req.body?.reason || "No reason provided"} (rejected by ${who(req)})`;
                const r = await query(
                    `UPDATE material_submissions SET approved = false, approval_reason = $2 WHERE id::text = $1 AND approved IS NULL RETURNING *`,
                    [String(req.params.id), reason],
                );
                res.json({ submission: r.rows[0] || null });
            } catch (err) {
                console.error("[same-price] reject error:", err);
                res.status(500).json({ message: "failed to reject same-price request" });
            }
        },
    );
}