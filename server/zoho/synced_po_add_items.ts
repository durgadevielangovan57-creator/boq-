import type { Express, Request, Response } from "express";
import { pool, query } from "../db/client";
import { authMiddleware, requireRole } from "../middleware";
import { ensurePoChangeHistoryTable, pairChanges, recordPoChanges } from "../po_change_history";

/**
 * =====================================================================
 * ADD MORE ITEMS TO AN ALREADY-SYNCED PURCHASE ORDER  (append only)
 * ---------------------------------------------------------------------
 *   POST /api/purchase-orders/:id/add-items
 *
 * For when more of a material (or a new material) is needed on a PO that is
 * approved and already in Zoho Books, and the team wants it ON THE SAME PO.
 *
 * GUARANTEE: existing lines are NEVER changed or removed.
 *   - Only INSERTs into purchase_order_items. There is no UPDATE or DELETE of
 *     any existing item row (quantity, rate, description, ids all stay).
 *   - Extra quantity of a material that is already on the PO is added as its own
 *     NEW line, it is not merged into the old line.
 *   - Header money totals only grow by the added lines. Nothing else on the PO
 *     header (status, dates, vendor, addresses, zoho ids) is touched, and
 *     zoho_update_pending is not set.
 *
 * This endpoint only saves locally. The caller then pushes the new lines to Zoho
 * with the existing, append-only POST /api/zoho-books/purchase-orders/:id/sync-new-items
 * (it re-sends every existing Zoho line unchanged with its line_item_id). If that
 * step fails, the saved lines stay and show up as "new items" to retry.
 *
 * For a fully SEPARATE PO instead, use "Create Purchase Order" (a new PO number).
 * =====================================================================
 */

const EPSILON = 0.005;
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const EDITABLE_LOCAL_STATUSES = ["approved", "ordered", "revised"];

export function registerSyncedPoAddItemsRoutes(app: Express) {
    const inFlight = new Set<string>();

    app.post(
        "/api/purchase-orders/:id/add-items",
        authMiddleware,
        requireRole("admin", "software_team", "purchase_team"),
        async (req: Request, res: Response) => {
            const id = String(req.params.id);
            if (inFlight.has(id)) {
                return res.status(409).json({ message: "Items are already being added to this Purchase Order. Please wait." });
            }
            inFlight.add(id);
            try {
                const { items, reason } = req.body || {};

                const poRes = await query(
                    `SELECT id::text AS id, po_number, source, status, zoho_sync_status, zoho_purchase_order_id,
                            zoho_update_pending, project_id, project_name, vendor_name
                       FROM purchase_orders WHERE id::text = $1`,
                    [id]
                );
                if (poRes.rows.length === 0) return res.status(404).json({ message: "Purchase Order not found." });
                const po = poRes.rows[0];
                const isManual = po.source === "manual";

                if (!EDITABLE_LOCAL_STATUSES.includes(norm(po.status))) {
                    return res.status(409).json({ message: `Items cannot be added to a Purchase Order in "${po.status}" status.` });
                }
                if (po.zoho_sync_status !== "synced" || !po.zoho_purchase_order_id) {
                    return res.status(409).json({ message: "This Purchase Order has not been synced to Zoho Books yet." });
                }
                if (po.zoho_update_pending) {
                    return res.status(409).json({
                        message: "This Purchase Order has edits waiting to be sent to Zoho Books. Use \u201cRetry Zoho Update\u201d first, then add more items.",
                    });
                }
                const reasonText = String(reason ?? "").trim();
                if (!reasonText) {
                    return res.status(422).json({ message: "Please enter a reason for adding these items." });
                }
                if (!Array.isArray(items) || items.length === 0) {
                    return res.status(400).json({ message: "Add at least one item." });
                }

                const clean = items.map((it: any) => {
                    const qty = Number(it.qty);
                    const rate = Number(it.rate);
                    const discountPercent = Number(it.discountPercent) || 0;
                    const gstPercentage = it.gstPercentage === undefined || it.gstPercentage === null || it.gstPercentage === "" ? 18 : Number(it.gstPercentage);
                    const taxable = qty * rate * (1 - discountPercent / 100);
                    return {
                        materialId: it.materialId ? String(it.materialId) : null,
                        item: String(it.item || "").trim(),
                        description: it.description ? String(it.description) : null,
                        unit: it.unit ? String(it.unit) : null,
                        hsnCode: it.hsnCode || null,
                        sacCode: it.sacCode || null,
                        qty,
                        rate,
                        discountPercent,
                        gstPercentage,
                        taxable,
                        tax: taxable * (gstPercentage / 100),
                    };
                });
                for (const it of clean) {
                    if (!it.item) return res.status(400).json({ message: "Every item needs a name." });
                    if (!Number.isFinite(it.qty) || it.qty <= 0) {
                        return res.status(400).json({ message: `Quantity of "${it.item}" must be greater than 0.` });
                    }
                    if (!Number.isFinite(it.rate) || it.rate < 0) {
                        return res.status(400).json({ message: `Rate of "${it.item}" is not valid.` });
                    }
                    if (!Number.isFinite(it.gstPercentage) || it.gstPercentage < 0) {
                        return res.status(400).json({ message: `GST % of "${it.item}" is not valid.` });
                    }
                }

                const addSubtotal = clean.reduce((a, it) => a + it.taxable, 0);
                const addTax = clean.reduce((a, it) => a + it.tax, 0);

                const changes = pairChanges(
                    clean.map((it) => ({
                        before: null,
                        after: { name: it.item, qty: it.qty, rate: it.rate, amount: it.taxable },
                    }))
                );
                const reasonMap: Record<string, string> = {};
                for (const c of changes) reasonMap[`${c.type}|${norm(c.itemName)}`] = reasonText;

                const client = await pool.connect();
                try {
                    await client.query("BEGIN");
                    // Re-check inside the transaction and lock the header row, so two people
                    // adding at once cannot both pass the checks.
                    const lock = await client.query(
                        `SELECT id FROM purchase_orders
                          WHERE id::text = $1 AND LOWER(status) IN ('approved','ordered','revised')
                            AND zoho_sync_status = 'synced' AND COALESCE(zoho_update_pending, false) = false
                          FOR UPDATE`,
                        [id]
                    );
                    if (lock.rows.length === 0) {
                        await client.query("ROLLBACK");
                        return res.status(409).json({ message: "This Purchase Order changed while you were editing it. Please refresh and try again." });
                    }

                    // Only INSERTs: existing item rows are never touched.
                    for (const it of clean) {
                        await client.query(
                            `INSERT INTO purchase_order_items
                                   (po_id, material_id, item, description, unit, qty, original_qty,
                                    rate, amount, hsn_code, sac_code, discount_percent, tax_amount,
                                    gst_percentage, qty_modified)
                                 VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,false)`,
                            [
                                id, it.materialId, it.item, it.description, it.unit, it.qty,
                                it.rate, money(it.taxable), it.hsnCode, it.sacCode,
                                it.discountPercent, money(it.tax), it.gstPercentage,
                            ]
                        );
                    }
                    // Header totals grow by the added lines only (generated POs store tax inside subtotal, as on creation).
                    await client.query(
                        `UPDATE purchase_orders SET
                               subtotal = COALESCE(subtotal::numeric, 0) + $1::numeric,
                               tax = COALESCE(tax::numeric, 0) + $2::numeric,
                               total = COALESCE(total::numeric, 0) + $3::numeric
                         WHERE id::text = $4`,
                        [money(addSubtotal), money(isManual ? addTax : 0), money(isManual ? addSubtotal + addTax : addSubtotal), id]
                    );
                    await ensurePoChangeHistoryTable();
                    await recordPoChanges(client, po, changes, reasonMap, reasonText, "add_items", (req as any).user);
                    await client.query("COMMIT");
                } catch (txErr) {
                    try {
                        await client.query("ROLLBACK");
                    } catch {
                        /* already rolled back */
                    }
                    throw txErr;
                } finally {
                    client.release();
                }

                console.log(`[zoho-add-items-local] PO ${po.po_number}: ${clean.length} item(s) appended locally`);
                return res.json({
                    message: "Items added to this Purchase Order. Existing lines were not changed.",
                    addedCount: clean.length,
                    needsZohoSync: true,
                });
            } catch (err: any) {
                console.error("POST /api/purchase-orders/:id/add-items error:", err?.message || err);
                return res.status(500).json({ message: "Failed to add items to the Purchase Order." });
            } finally {
                inFlight.delete(id);
            }
        }
    );

    console.log("[zoho-add-items-local] routes registered");
}