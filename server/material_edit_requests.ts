import type { Express, Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { pool, query } from "./db/client";
import { authMiddleware } from "./middleware";

/**
 * =====================================================================
 * MATERIAL EDIT -> ADMIN APPROVAL  (additive / isolated)
 * ---------------------------------------------------------------------
 * When someone who is NOT admin / software_team edits an EXISTING material
 * (Overview -> Admin Dashboard -> Materials), the change is NOT saved.
 * It is stored as a request in the EXISTING material_submissions table with
 *     source = 'material_edit'
 * so it shows up in the EXISTING Material Approvals page (no new page).
 * The request keeps the old and the new value of every changed field.
 *
 *   POST /api/material-edit-requests          create a request
 *   GET  /api/material-edit-requests/pending  materials that have a pending request
 *
 * The existing  POST /api/material-submissions/:id/approve  and  /reject
 * handlers treat every row as a NEW catalog material, so (exactly like the
 * "same price" and "PO change" modules) two small pass-through interceptors
 * are registered BEFORE them. They act ONLY when the row's source is
 * 'material_edit'; for every other row they call next() and the existing
 * handlers run untouched.
 *
 *   approve : the changes are written to the SAME materials row (UPDATE, never
 *             an INSERT -> no duplicate material), request marked approved.
 *             Done in one transaction with the request row locked, so a double
 *             click / two admins can never apply it twice.
 *   reject  : request marked rejected; the material is not touched at all.
 *
 * Only admin / software_team can approve or reject these requests.
 * =====================================================================
 */

const SOURCE = "material_edit";
const DIRECT_ROLES = ["admin", "software_team"]; // may save directly (no approval needed)
const APPROVER_ROLES = ["admin", "software_team"];

// request field (same names the dashboard already sends to PUT /api/materials/:id) -> label
const FIELDS: Record<string, string> = {
    name: "Name",
    code: "Code",
    rate: "Rate",
    shop_id: "Shop",
    unit: "Unit",
    category: "Category",
    subcategory: "Sub Category",
    product: "Product",
    brandname: "Brand",
    modelnumber: "Model Number",
    technicalspecification: "Technical Specification",
    dimensions: "Dimensions",
    finishtype: "Finish",
    metaltype: "Metal Type",
    image: "Image",
    attributes: "Attributes",
    min_quantity: "Min Quantity",
    max_quantity: "Max Quantity",
};
const NUMERIC = new Set(["rate", "min_quantity", "max_quantity"]);

let ensured: Promise<void> | null = null;
function ensureColumns(): Promise<void> {
    if (ensured) return ensured;
    ensured = (async () => {
        try {
            await query(`ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS requested_by_name TEXT`);
            await query(`ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS edit_payload JSONB`);
        } catch (e: any) {
            ensured = null;
            console.error("[material-edit] column setup failed:", e?.message);
        }
    })();
    return ensured;
}

const who = (req: Request): string => {
    const u = (req as any).user;
    return u?.fullName || u?.username || u?.name || "Unknown";
};

const isEmpty = (v: any) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const str = (v: any) => (isEmpty(v) ? "" : typeof v === "object" ? JSON.stringify(v) : String(v).trim());

function sameValue(key: string, a: any, b: any): boolean {
    if (NUMERIC.has(key)) {
        if (isEmpty(a) && isEmpty(b)) return true;
        if (isEmpty(a) || isEmpty(b)) return false;
        return Math.abs(Number(a) - Number(b)) < 0.005;
    }
    if (key === "attributes") {
        const norm = (v: any) => {
            if (isEmpty(v)) return "";
            try { return JSON.stringify(typeof v === "string" ? JSON.parse(v) : v); } catch { return str(v); }
        };
        return norm(a) === norm(b);
    }
    return str(a) === str(b);
}

export async function registerMaterialEditRequestRoutes(app: Express) {
    await ensureColumns();

    // ---- materials that already have a pending request ------------------
    app.get("/api/material-edit-requests/pending", authMiddleware, async (_req: Request, res: Response) => {
        try {
            await ensureColumns();
            const r = await query(
                `SELECT id::text AS submission_id, previous_material_id AS material_id, requested_by_name, submitted_at
                   FROM material_submissions WHERE source = $1 AND approved IS NULL`,
                [SOURCE],
            );
            res.json({ items: r.rows });
        } catch (err) {
            console.error("[material-edit] pending error:", err);
            res.status(500).json({ message: "error" });
        }
    });

    // ---- create a request ------------------------------------------------
    app.post("/api/material-edit-requests", authMiddleware, async (req: Request, res: Response) => {
        try {
            await ensureColumns();
            const user = (req as any).user;
            if (DIRECT_ROLES.includes(user?.role)) {
                return res.status(400).json({ message: "Your role can save material changes directly." });
            }
            const materialId = String(req.body?.materialId || "").trim();
            const incoming = req.body?.changes && typeof req.body.changes === "object" ? req.body.changes : {};
            if (!materialId) return res.status(400).json({ message: "materialId is required" });

            const mr = await query(
                `SELECT m.*, s.name AS shop_name FROM materials m LEFT JOIN shops s ON s.id = m.shop_id WHERE m.id::text = $1`,
                [materialId],
            );
            const mat = mr.rows[0];
            if (!mat) return res.status(404).json({ message: "Material not found" });

            // keep ONLY fields that really differ from what is saved now
            const changes: Record<string, any> = {};
            const previous: Record<string, any> = {};
            for (const key of Object.keys(FIELDS)) {
                if (incoming[key] === undefined) continue;
                let next = incoming[key];
                if (key === "shop_id" && next === "") next = null;
                if (NUMERIC.has(key)) {
                    if (isEmpty(next)) next = key === "rate" ? undefined : null;
                    else {
                        const n = Number(next);
                        if (!Number.isFinite(n) || n < 0) {
                            return res.status(400).json({ message: `${FIELDS[key]} must be a valid non-negative number` });
                        }
                        next = n;
                    }
                    if (next === undefined) continue; // an empty rate is ignored (never clears the rate)
                }
                if (sameValue(key, mat[key], next)) continue;
                changes[key] = next;
                previous[key] = mat[key] ?? null;
            }
            if (Object.keys(changes).length === 0) {
                return res.status(400).json({ message: "Nothing was changed, so there is nothing to send for approval." });
            }

            // quantity range must stay valid (same rule the normal save enforces)
            {
                const min = "min_quantity" in changes ? changes.min_quantity : mat.min_quantity;
                const max = "max_quantity" in changes ? changes.max_quantity : mat.max_quantity;
                if (!isEmpty(min) && !isEmpty(max) && Number(min) > Number(max)) {
                    return res.status(400).json({ message: "Min Quantity cannot be greater than Max Quantity" });
                }
            }

            // no duplicates: one waiting request per material
            const dup = await query(
                `SELECT requested_by_name FROM material_submissions
                  WHERE source = $1 AND approved IS NULL AND previous_material_id = $2 LIMIT 1`,
                [SOURCE, materialId],
            );
            if (dup.rows.length) {
                return res.status(409).json({
                    message: `An edit request for this material is already waiting for admin approval${dup.rows[0].requested_by_name ? ` (requested by ${dup.rows[0].requested_by_name})` : ""}.`,
                });
            }

            // shop names (for the approval card)
            let newShopName: string | null = mat.shop_name ?? null;
            if ("shop_id" in changes) {
                newShopName = null;
                if (changes.shop_id) {
                    const sr = await query(`SELECT name FROM shops WHERE id::text = $1`, [String(changes.shop_id)]);
                    if (!sr.rows[0]) return res.status(400).json({ message: "Selected shop does not exist" });
                    newShopName = sr.rows[0].name;
                }
            }

            const newRate = "rate" in changes ? changes.rate : mat.rate;
            const id = randomUUID();
            await query(
                `INSERT INTO material_submissions
                   (id, shop_id, rate, unit, category, submitted_by, submitted_at, approved,
                    source, previous_material_id, material_name, requested_shop_name, previous_shop_name,
                    previous_rate, requested_by_name, edit_payload)
                 VALUES ($1,$2,$3,$4,$5,$6,NOW(),NULL,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
                [
                    id,
                    "shop_id" in changes ? changes.shop_id : mat.shop_id,
                    newRate,
                    "unit" in changes ? changes.unit : mat.unit,
                    "category" in changes ? changes.category : mat.category,
                    user?.id ?? null,
                    SOURCE,
                    String(mat.id),
                    "name" in changes ? changes.name : mat.name,
                    newShopName,
                    mat.shop_name ?? null,
                    mat.rate,
                    who(req),
                    JSON.stringify({ changes, previous, labels: FIELDS }),
                ],
            );
            res.json({ ok: true, request_id: id, changed: Object.keys(changes) });
        } catch (err) {
            console.error("[material-edit] create error:", err);
            res.status(500).json({ message: "Could not send the edit for approval" });
        }
    });

    // ---- interceptor: approve (only for material_edit rows) -----------------
    app.post("/api/material-submissions/:id/approve", authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
        let probe: any;
        try {
            const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
            probe = r.rows[0];
        } catch {
            return next();
        }
        if (!probe || probe.source !== SOURCE) return next(); // existing handler runs untouched

        const user = (req as any).user;
        if (!APPROVER_ROLES.includes(user?.role)) {
            return res.status(403).json({ message: "Only an admin can approve material edits." });
        }

        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            // lock the request: simultaneous approvals queue here, the 2nd one sees approved != NULL
            const sr = await client.query(`SELECT * FROM material_submissions WHERE id::text = $1 FOR UPDATE`, [String(req.params.id)]);
            const sub = sr.rows[0];
            if (!sub || sub.approved !== null) {
                await client.query("ROLLBACK");
                return res.status(400).json({ message: sub?.approved === true ? "This request has already been approved." : "This request is no longer pending." });
            }
            let payload: any = sub.edit_payload;
            if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { payload = null; } }
            const changes: Record<string, any> = payload?.changes || {};
            const keys = Object.keys(changes).filter((k) => k in FIELDS);
            if (!keys.length) {
                await client.query("ROLLBACK");
                return res.status(400).json({ message: "This request has no changes to apply." });
            }

            const mr = await client.query(`SELECT * FROM materials WHERE id::text = $1 FOR UPDATE`, [String(sub.previous_material_id)]);
            const mat = mr.rows[0];
            if (!mat) {
                await client.query("ROLLBACK");
                return res.status(404).json({ message: "The material no longer exists." });
            }

            // the rate must still be the one the requester saw
            if (!isEmpty(sub.previous_rate) && Math.abs(Number(mat.rate) - Number(sub.previous_rate)) >= 0.005) {
                await client.query("ROLLBACK");
                return res.status(409).json({ message: "The material's rate was changed after this request was made. Reject it and raise a new request." });
            }

            // the requested shop must still exist
            if ("shop_id" in changes && changes.shop_id) {
                const sh = await client.query(`SELECT 1 FROM shops WHERE id::text = $1`, [String(changes.shop_id)]);
                if (!sh.rows[0]) {
                    await client.query("ROLLBACK");
                    return res.status(409).json({ message: "The requested shop no longer exists. Reject this request." });
                }
            }

            const sets: string[] = [];
            const vals: any[] = [];
            let i = 1;
            for (const k of keys) {
                sets.push(`${k} = $${i++}`);
                vals.push(k === "attributes" ? JSON.stringify(changes[k]) : changes[k]);
            }
            vals.push(String(mat.id));
            await client.query(`UPDATE materials SET ${sets.join(", ")} WHERE id::text = $${i}`, vals);

            const approverName = who(req);
            const upd = await client.query(
                `UPDATE material_submissions SET approved = true, approved_by = $2, approved_by_name = $3, approved_at = NOW()
                  WHERE id::text = $1 AND approved IS NULL RETURNING *`,
                [String(req.params.id), user?.id ?? null, approverName],
            );
            await client.query("COMMIT");

            // rate-history "changed by" = the person who made the edit (best effort, after commit)
            if ("rate" in changes) {
                query(
                    `UPDATE material_price_history SET changed_by = $2
                      WHERE id = (SELECT id FROM material_price_history
                                   WHERE material_id = $1 AND changed_by IS NULL AND source = 'updated'
                                   ORDER BY changed_at DESC LIMIT 1)`,
                    [String(mat.id), sub.requested_by_name || approverName],
                ).catch((e: any) => console.warn("[material-edit] history attribute failed:", e?.message));
            }
            return res.json({ submission: upd.rows[0], material: { id: String(mat.id) }, material_edit: true });
        } catch (err: any) {
            try { await client.query("ROLLBACK"); } catch { /* ignore */ }
            console.error("[material-edit] approve error:", err?.message || err);
            return res.status(500).json({ message: "failed to approve material edit" });
        } finally {
            client.release();
        }
    });

    // ---- interceptor: reject (only for material_edit rows) --------------------
    app.post("/api/material-submissions/:id/reject", authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
        let row: any;
        try {
            const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
            row = r.rows[0];
        } catch {
            return next();
        }
        if (!row || row.source !== SOURCE) return next();

        try {
            const user = (req as any).user;
            if (!APPROVER_ROLES.includes(user?.role)) {
                return res.status(403).json({ message: "Only an admin can reject material edits." });
            }
            const reason = `${req.body?.reason || "No reason provided"} (rejected by ${who(req)})`;
            const r = await query(
                `UPDATE material_submissions SET approved = false, approval_reason = $2 WHERE id::text = $1 AND approved IS NULL RETURNING *`,
                [String(req.params.id), reason],
            );
            res.json({ submission: r.rows[0] || null }); // the material itself is never touched
        } catch (err) {
            console.error("[material-edit] reject error:", err);
            res.status(500).json({ message: "failed to reject material edit" });
        }
    });
}