import type { Express, Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { pool, query } from "./db/client";
import { authMiddleware } from "./middleware";

/**
 * =====================================================================
 * PURCHASE ORDER  ->  MATERIALS APPROVAL  (additive / isolated)
 * ---------------------------------------------------------------------
 * When an employee edits an EXISTING Purchase Order and
 *   (a) changes the RATE of a material, or
 *   (b) changes the SHOP (vendor) of the PO to one that does not yet have that material,
 * the permanent material master is NOT touched. Instead one pending row is stored in the
 * EXISTING material_submissions table, so it shows on the EXISTING Material Approvals page:
 *
 *   source = 'po_rate_change'   rate of an existing materials row (material + shop) changes
 *   source = 'po_shop_change'   a materials row for (same material + new shop) is created
 *
 * The existing  POST /api/material-submissions/:id/approve  and  /reject  handlers treat every
 * row as a brand-new catalog material. Like material_same_price_requests.ts, this module
 * registers two pass-through interceptors BEFORE them. They act ONLY for the two sources
 * above; for every other row they call next() and the existing handlers run unchanged.
 *
 * On approval (one DB transaction, row-locked, processed once):
 *   po_rate_change : UPDATE materials SET rate = requested WHERE id = <that material>
 *                    (the existing DB trigger writes material_price_history)
 *   po_shop_change : if the material already exists in the shop -> reuse it and only update its
 *                    rate; otherwise INSERT one materials row copied from the original material.
 * On rejection: only the request row is closed. materials is never touched.
 * The PO itself is never modified by approval or rejection.
 *
 * Called (best effort, never blocks / fails a PO save) from:
 *   PUT  /api/purchase-orders/:id/edit-synced   (zoho/synced_po_edit.ts)
 *   POST /api/purchase-orders/:id/revise        (routes.ts)
 * =====================================================================
 */

export const PO_RATE_SOURCE = "po_rate_change";
export const PO_SHOP_SOURCE = "po_shop_change";
const PO_SOURCES = [PO_RATE_SOURCE, PO_SHOP_SOURCE];
const APPROVER_ROLES = ["admin", "software_team", "purchase_team", "finance_team"];
const EPS = 0.005;

let ensured: Promise<void> | null = null;
export function ensurePoMaterialRequestColumns(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        const stmts = [
            `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS requested_by_name TEXT`,
            `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS po_id TEXT`,
            `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS po_number TEXT`,
            `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS po_project_name TEXT`,
            `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS po_reason TEXT`,
            // Hard guarantee: at most ONE pending request per (type, material, target shop).
            `CREATE UNIQUE INDEX IF NOT EXISTS uq_ms_po_pending
               ON material_submissions (source, previous_material_id, COALESCE(shop_id::text, ''))
               WHERE approved IS NULL AND source IN ('po_rate_change','po_shop_change')`,
        ];
        try {
            for (const s of stmts) await query(s);
        } catch (e: any) {
            ensured = null;
            console.error("[po-material-requests] column setup failed:", e?.message);
            throw e;
        }
    })();
    return ensured;
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const whoUser = (u: any): string => u?.fullName || u?.username || u?.name || "Unknown";

export interface PoLineChange {
    materialId: string | null | undefined;
    name: string;
    /** rate on the PO before this save (null = line did not exist -> nothing to detect) */
    prevRate: number | null;
    newRate: number;
    reason?: string | null;
}

export interface PoMaterialChangeInput {
    po: { id: string; po_number: string; project_name?: string | null };
    /** shop (vendor) the PO had before / has after this save */
    prevShopId?: string | null;
    newShopId?: string | null;
    lines: PoLineChange[];
    user: any;
}

/** Finds the materials row for (same material, given shop), if one already exists. */
async function findMaterialInShop(runner: { query: Function }, base: any, shopId: string) {
    const r = await runner.query(
        `SELECT id::text AS id, name, rate, shop_id::text AS shop_id FROM materials
          WHERE shop_id::text = $1
            AND COALESCE(disabled, false) = false
            AND (
                  ($2::text IS NOT NULL AND template_id::text = $2::text)
               OR (LOWER(TRIM(name)) = LOWER(TRIM($3)) AND LOWER(TRIM(COALESCE(brandname,''))) = LOWER(TRIM(COALESCE($4,''))))
            )
          ORDER BY created_at ASC LIMIT 1`,
        [shopId, base.template_id ?? null, base.name, base.brandname ?? null],
    );
    return r.rows[0] || null;
}

/**
 * Detects rate / shop changes made on a PO save and files approval requests.
 * Never throws into the caller's flow: returns a summary and swallows errors.
 */
export async function submitPoMaterialChangeRequests(input: PoMaterialChangeInput): Promise<{ created: number; skipped: number }> {
    const out = { created: 0, skipped: 0 };
    try {
        await ensurePoMaterialRequestColumns();
        const user = input.user;
        const shopChanged = !!input.newShopId && !!input.prevShopId && String(input.newShopId) !== String(input.prevShopId);
        const targetShopId = input.newShopId ? String(input.newShopId) : null;
        if (!targetShopId) return out;

        for (const line of input.lines) {
            try {
                if (!Number.isFinite(line.newRate) || line.newRate <= 0) { console.log(`[po-material-requests] skip "${line.name}": new rate not > 0`); out.skipped++; continue; }
                if (line.prevRate == null) { console.log(`[po-material-requests] skip "${line.name}": newly added line`); out.skipped++; continue; } // not a change
                const rateEdited = Math.abs(line.newRate - line.prevRate) > EPS;
                if (!rateEdited && !shopChanged) { out.skipped++; continue; }

                const baseRes = await query(
                    `SELECT m.id::text AS id, m.name, m.rate, m.unit, m.category, m.brandname, m.template_id::text AS template_id,
                            m.shop_id::text AS shop_id, s.name AS shop_name
                       FROM materials m LEFT JOIN shops s ON s.id = m.shop_id
                      WHERE m.id::text = $1`,
                    [String(line.materialId)],
                );
                let base = line.materialId ? baseRes.rows[0] : null;
                if (!base) {
                    // The PO line may not carry a real materials id (e.g. it holds the PO item id):
                    // fall back to the same-named material in the PO's shop.
                    const shops = [input.prevShopId, input.newShopId].filter(Boolean).map(String);
                    const nr = await query(
                        `SELECT m.id::text AS id, m.name, m.rate, m.unit, m.category, m.brandname, m.template_id::text AS template_id,
                                m.shop_id::text AS shop_id, s.name AS shop_name
                           FROM materials m LEFT JOIN shops s ON s.id = m.shop_id
                          WHERE LOWER(TRIM(m.name)) = LOWER(TRIM($1)) AND m.shop_id::text = ANY($2::text[])
                            AND COALESCE(m.disabled, false) = false
                          ORDER BY (m.shop_id::text = $3) DESC, m.created_at ASC LIMIT 1`,
                        [line.name, shops, String(input.prevShopId || input.newShopId)],
                    );
                    base = nr.rows[0];
                }
                if (!base) { console.log(`[po-material-requests] skip "${line.name}": no material master record found (materialId=${line.materialId})`); out.skipped++; continue; }

                // The master record for the PO's (new) shop: reuse if it exists.
                const target = base.shop_id === targetShopId ? base : await findMaterialInShop({ query }, base, targetShopId);
                const common = [user?.id ?? null, whoUser(user), input.po.id, input.po.po_number, input.po.project_name || null, line.reason || null];

                if (!target) {
                    // ---- Shop changed and the material does not exist in that shop ----
                    const shopRow = await query(`SELECT name FROM shops WHERE id::text = $1`, [targetShopId]);
                    const ins = await query(
                        `INSERT INTO material_submissions
                           (id, shop_id, rate, unit, category, submitted_by, submitted_at, approved, source,
                            previous_material_id, material_name, requested_shop_name, previous_shop_name, previous_rate,
                            requested_by_name, po_id, po_number, po_project_name, po_reason)
                         VALUES ($1,$2,$3,$4,$5,$6,NOW(),NULL,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
                         ON CONFLICT DO NOTHING RETURNING id`,
                        [randomUUID(), targetShopId, line.newRate, base.unit, base.category, common[0], PO_SHOP_SOURCE,
                        base.id, base.name, shopRow.rows[0]?.name || null, base.shop_name, base.rate, common[1], common[2], common[3], common[4], common[5]],
                    );
                    if (ins.rows.length) out.created++;
                    else {
                        // already pending: refresh requested rate / PO details in place, never add a second row
                        await query(
                            `UPDATE material_submissions SET rate = $3, po_id = $4, po_number = $5, po_project_name = $6, po_reason = COALESCE($7, po_reason)
                              WHERE approved IS NULL AND source = $1 AND previous_material_id = $2 AND shop_id::text = $8`,
                            [PO_SHOP_SOURCE, base.id, line.newRate, common[2], common[3], common[4], common[5], targetShopId],
                        );
                        out.skipped++;
                    }
                    continue;
                }

                // ---- Existing (or reused) shop-material: rate change only ----
                if (Math.abs(Number(target.rate) - line.newRate) <= EPS) { out.skipped++; continue; }
                const tRes = await query(
                    `SELECT m.id::text AS id, m.name, m.rate, m.unit, m.category, m.shop_id::text AS shop_id, s.name AS shop_name
                       FROM materials m LEFT JOIN shops s ON s.id = m.shop_id WHERE m.id::text = $1`,
                    [target.id],
                );
                const t = tRes.rows[0];
                if (!t) { out.skipped++; continue; }
                const ins = await query(
                    `INSERT INTO material_submissions
                       (id, shop_id, rate, unit, category, submitted_by, submitted_at, approved, source,
                        previous_material_id, material_name, requested_shop_name, previous_shop_name, previous_rate,
                        requested_by_name, po_id, po_number, po_project_name, po_reason)
                     VALUES ($1,$2,$3,$4,$5,$6,NOW(),NULL,$7,$8,$9,$10,$10,$11,$12,$13,$14,$15,$16)
                     ON CONFLICT DO NOTHING RETURNING id`,
                    [randomUUID(), t.shop_id, line.newRate, t.unit, t.category, common[0], PO_RATE_SOURCE,
                    t.id, t.name, t.shop_name, t.rate, common[1], common[2], common[3], common[4], common[5]],
                );
                if (ins.rows.length) out.created++;
                else {
                    await query(
                        `UPDATE material_submissions SET rate = $2, po_id = $3, po_number = $4, po_project_name = $5, po_reason = COALESCE($6, po_reason)
                          WHERE approved IS NULL AND source = $1 AND previous_material_id = $7`,
                        [PO_RATE_SOURCE, line.newRate, common[2], common[3], common[4], common[5], target.id],
                    );
                    out.skipped++;
                }
            } catch (lineErr: any) {
                console.error("[po-material-requests] line failed (ignored):", lineErr?.message || lineErr);
            }
        }
    } catch (e: any) {
        console.error("[po-material-requests] failed (ignored, PO save unaffected):", e?.message || e);
    }
    console.log(`[po-material-requests] PO ${input.po.po_number}: created ${out.created}, skipped ${out.skipped}`);
    return out;
}

export async function registerPoMaterialChangeRequestRoutes(app: Express) {
    try {
        await ensurePoMaterialRequestColumns();
    } catch {
        /* retried lazily on first use */
    }

    // ---- interceptor: approve (only for PO-originated rows) ----------------
    app.post("/api/material-submissions/:id/approve", authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
        let probe: any;
        try {
            const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
            probe = r.rows[0];
        } catch {
            return next();
        }
        if (!probe || !PO_SOURCES.includes(probe.source)) return next(); // existing handler runs untouched

        const user = (req as any).user;
        if (!APPROVER_ROLES.includes(user?.role)) return res.status(403).json({ message: "Forbidden" });

        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            // Lock the request row: simultaneous approvals queue here and the 2nd sees approved != NULL.
            const sr = await client.query(`SELECT * FROM material_submissions WHERE id::text = $1 FOR UPDATE`, [String(req.params.id)]);
            const sub = sr.rows[0];
            if (!sub || sub.approved !== null) {
                await client.query("ROLLBACK");
                return res.status(400).json({ message: sub?.approved === true ? "This request has already been approved." : "This request is no longer pending." });
            }
            if (user?.role !== "admin" && sub.submitted_by && String(sub.submitted_by) === String(user?.id)) {
                await client.query("ROLLBACK");
                return res.status(403).json({ message: "You cannot approve your own request." });
            }
            const rate = Number(sub.rate);
            if (!Number.isFinite(rate) || rate <= 0) {
                await client.query("ROLLBACK");
                return res.status(400).json({ message: "Requested rate is not valid." });
            }

            const mr = await client.query(`SELECT * FROM materials WHERE id::text = $1 FOR UPDATE`, [String(sub.previous_material_id)]);
            const base = mr.rows[0];
            if (!base) {
                await client.query("ROLLBACK");
                return res.status(404).json({ message: "The material no longer exists." });
            }

            let materialId: string;
            let created = false;
            if (sub.source === PO_RATE_SOURCE) {
                await client.query(`UPDATE materials SET rate = $2 WHERE id::text = $1`, [base.id, rate]);
                materialId = String(base.id);
            } else {
                // Serialise per (shop, material) so two approvals can never both insert.
                await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`po-shop:${sub.shop_id}:${norm(base.name)}`]);
                const existing = await findMaterialInShop(client, { ...base, template_id: base.template_id ? String(base.template_id) : null }, String(sub.shop_id));
                if (existing) {
                    // already there (created meanwhile): reuse, only the rate is applied
                    await client.query(`UPDATE materials SET rate = $2 WHERE id::text = $1`, [existing.id, rate]);
                    materialId = existing.id;
                } else {
                    materialId = randomUUID();
                    await client.query(
                        `INSERT INTO materials (id, name, code, rate, shop_id, unit, category, brandname, modelnumber, subcategory, product,
                                                technicalspecification, template_id, image, hsn_code, sac_code, approved, is_project_pricing,
                                                min_quantity, max_quantity)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true,$17,$18,$19)`,
                        [materialId, base.name, base.code, rate, sub.shop_id, base.unit, base.category, base.brandname, base.modelnumber,
                            base.subcategory, base.product, base.technicalspecification, base.template_id, base.image, base.hsn_code,
                            base.sac_code, base.is_project_pricing === true, base.min_quantity ?? null, base.max_quantity ?? null],
                    );
                    created = true;
                }
            }

            const approverName = whoUser(user);
            const upd = await client.query(
                `UPDATE material_submissions SET approved = true, approved_by = $2, approved_by_name = $3, approved_at = NOW()
                  WHERE id::text = $1 AND approved IS NULL RETURNING *`,
                [String(req.params.id), user?.id ?? null, approverName],
            );
            if (created || sub.source === PO_SHOP_SOURCE) {
                try {
                    await client.query("SAVEPOINT trk");
                    await client.query(
                        `UPDATE materials SET source_submission_id = $2, approved_by = $3, approved_by_name = $4, approved_at = NOW() WHERE id::text = $1`,
                        [materialId, String(req.params.id), user?.id ?? null, approverName],
                    );
                } catch {
                    await client.query("ROLLBACK TO SAVEPOINT trk"); // tracking columns are optional
                }
            }
            await client.query("COMMIT");
            return res.json({ submission: upd.rows[0], material: { id: materialId }, po_request: true });
        } catch (err: any) {
            try { await client.query("ROLLBACK"); } catch { /* ignore */ }
            console.error("[po-material-requests] approve error:", err?.message || err);
            return res.status(500).json({ message: "failed to approve request" });
        } finally {
            client.release();
        }
    });

    // ---- interceptor: reject (only for PO-originated rows) -----------------
    app.post("/api/material-submissions/:id/reject", authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
        let probe: any;
        try {
            const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
            probe = r.rows[0];
        } catch {
            return next();
        }
        if (!probe || !PO_SOURCES.includes(probe.source)) return next();

        try {
            const user = (req as any).user;
            if (!APPROVER_ROLES.includes(user?.role)) return res.status(403).json({ message: "Forbidden" });
            const reason = `${req.body?.reason || "No reason provided"} (rejected by ${whoUser(user)})`;
            // materials is deliberately NOT touched on rejection.
            const r = await query(
                `UPDATE material_submissions SET approved = false, approval_reason = $2 WHERE id::text = $1 AND approved IS NULL RETURNING *`,
                [String(req.params.id), reason],
            );
            if (!r.rows[0]) return res.status(400).json({ message: "This request is no longer pending." });
            return res.json({ submission: r.rows[0] });
        } catch (err: any) {
            console.error("[po-material-requests] reject error:", err?.message || err);
            return res.status(500).json({ message: "failed to reject request" });
        }
    });

    console.log("[po-material-requests] routes registered");
}