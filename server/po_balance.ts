/**
 * Split a generated (annexure) PO into several POs, or order from what is left of it.
 * No existing amount or item is changed, and no new table or column is needed. The only
 * change to an existing PO: an unordered parent becomes "revised" once it is split.
 *
 *   GET  /api/purchase-orders/:id/balance   items with quantity still left
 *   POST /api/purchase-orders/:id/balance   { items: [{ key, qty }] } -> new DRAFT PO
 *
 * Every revision (-R1, -R2, ...) counts as a part already taken from the first PO.
 * Balance is worked out in MONEY (qty x rate), the same as the PO list:
 *   value on the first PO - all revisions - balance POs (<base>-B1, -B2, ...) - -Deferred POs.
 * The quantity offered is that value at the first PO's rate.
 * Saving "Revise" on a balance PO that is still a draft (not in Zoho Books) updates that
 * same PO instead of creating a -R1 copy. All other POs revise as before.
 *
 * It is worked out on every request, so deleting or reducing a balance PO gives the
 * quantity back automatically.
 */
import type { Express, Request, Response } from "express";
import { pool } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { ensurePoChangeHistoryTable, pairChanges, recordPoChanges } from "./po_change_history";
import { submitPoMaterialChangeRequests } from "./po_material_change_requests";

const EPSILON = 0.005;
const round2 = (n: number) => Math.round(n * 100) / 100;
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const keyOf = (i: any) => `${norm(i.item)}|${norm(i.unit)}`;
const stripRevision = (n: string) => n.replace(/-R\d+$/, "");
const revisionOf = (n: string) => Number(n.match(/-R(\d+)$/)?.[1] || 0);
export const baseNumberOf = (n: string) => stripRevision(n).replace(/-Deferred\d+$/, "");
const isBalanceNumber = (n: string) => /-B\d+$/.test(baseNumberOf(n));

/** Latest non-rejected revision of every PO number (ignoring the -R suffix). */
function latestVersions(pos: any[]) {
    const latest = new Map<string, any>();
    for (const p of pos) {
        if (norm(p.status) === "rejected") continue;
        const k = stripRevision(p.po_number);
        const cur = latest.get(k);
        if (!cur || revisionOf(p.po_number) > revisionOf(cur.po_number)) latest.set(k, p);
    }
    return latest;
}

type Db = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

async function loadBalance(db: Db, id: string) {
    const po = (await db.query(`SELECT * FROM purchase_orders WHERE id::text = $1`, [id])).rows[0];
    if (!po) return null;
    const base = baseNumberOf(po.po_number);
    const none = (reason: string) => ({ base, source: po, items: [] as any[], family: [] as any[], reason });
    if (po.source === "manual") return none("Balance POs are available for annexure POs only.");
    if (isBalanceNumber(po.po_number)) return none("Unused quantity of a balance PO returns to the original PO.");

    const family = (await db.query(
        `SELECT * FROM purchase_orders WHERE project_id::text = $1 AND starts_with(po_number, $2)`,
        [String(po.project_id), base]
    )).rows;
    const source = latestVersions(family).get(base);
    if (!source) return none("No active version of this PO was found.");

    const childPrefix = `${base}-B`;
    const children = Array.from(
        latestVersions(family.filter((p) => p.po_number.startsWith(childPrefix) && isBalanceNumber(p.po_number))).values()
    );
    const live = family.filter((p) => norm(p.status) !== "rejected");
    const root = family.find((p) => p.po_number === base) ?? source;
    const revisions = live.filter((p) => stripRevision(p.po_number) === base && revisionOf(p.po_number) > 0);
    // A PO with no revisions can be split in full, unless the whole of it is already ordered.
    if (revisions.length === 0 && (["approved", "ordered", "delivered"].includes(norm(root.status)) || root.zoho_sync_status === "synced")) {
        return none("This PO is already approved or in Zoho Books as one full order, so it cannot be split.");
    }
    const parts = revisions;
    const deferred = Array.from(latestVersions(live.filter((p) =>
        p.po_number.startsWith(`${base}-Deferred`))).values());
    const itemsOf = async (pos: any[]) =>
        pos.length === 0
            ? []
            : (await db.query(`SELECT * FROM purchase_order_items WHERE po_id::text = ANY($1::text[])`,
                [pos.map((p) => String(p.id))])).rows;

    const lines = new Map<string, any>();
    const valueOf = (i: any) => (Number(i.qty) || 0) * (Number(i.rate) || 0);
    for (const i of await itemsOf([root])) {
        const k = keyOf(i);
        const line = lines.get(k) || { key: k, row: i, originalQty: 0, originalValue: 0, usedValue: 0 };
        line.originalQty += Number(i.qty) || 0;
        line.originalValue += valueOf(i);
        lines.set(k, line);
    }
    // Items added later (not on the first PO) use up the balance money too.
    let extra = 0;
    for (const i of await itemsOf([...parts, ...deferred])) {
        if (!lines.has(keyOf(i))) extra += valueOf(i);
        const line = lines.get(keyOf(i));
        if (line) line.usedValue += valueOf(i);
    }
    const taken = new Map<string, number>();
    for (const i of await itemsOf(children)) {
        if (!lines.has(keyOf(i))) extra += valueOf(i);
        taken.set(keyOf(i), (taken.get(keyOf(i)) || 0) + valueOf(i));
    }
    const items = Array.from(lines.values())
        .map((l) => {
            const inBalancePos = round2(taken.get(l.key) || 0);
            const rate = l.originalQty > 0 ? round2(l.originalValue / l.originalQty) : 0;
            let balanceValue = round2(l.originalValue - l.usedValue - inBalancePos);
            const otherItems = round2(Math.min(extra, Math.max(balanceValue, 0)));
            extra -= otherItems;
            balanceValue = round2(balanceValue - otherItems);
            // Rounded down, so the new PO can never be worth more than the balance.
            const balanceQty = rate > 0 ? Math.floor((balanceValue / rate) * 100 + 1e-6) / 100 : 0;
            return { ...l, inBalancePos, otherItems, balanceValue, balanceQty, rate };
        })
        .filter((l) => l.balanceQty > EPSILON);
    return { base, source, items, family, reason: "" };
}

const publicItem = (l: any) => ({
    key: l.key,
    item: l.row.item,
    unit: l.row.unit,
    originalValue: round2(l.originalValue),
    usedValue: round2(l.usedValue),
    otherItems: l.otherItems,
    balanceValue: l.balanceValue,
    inBalancePos: l.inBalancePos,
    balanceQty: l.balanceQty,
    rate: l.rate,
});

export function registerPoBalanceRoutes(app: Express) {
    const roles = requireRole("admin", "software_team", "purchase_team");

    // Registered before the normal revise route: it handles draft balance POs and passes
    // every other PO on with next().
    app.post("/api/purchase-orders/:id/revise", authMiddleware, async (req: Request, res: Response, next) => {
        const client = await pool.connect();
        try {
            const id = String(req.params.id);
            await client.query("BEGIN");
            const po = (await client.query(`SELECT * FROM purchase_orders WHERE id::text = $1 FOR UPDATE`, [id])).rows[0];
            const editable = po && po.source !== "manual" && isBalanceNumber(po.po_number) &&
                ["draft", "rejected"].includes(norm(po.status)) && !po.zoho_purchase_order_id && po.zoho_sync_status !== "synced";
            if (!editable) {
                await client.query("ROLLBACK");
                return next();
            }

            const { items, reason, changeReasons, delivery_date, shippingAddress, paymentTerms, vendor_id, vendor_name } = req.body || {};
            const num = (v: unknown) => parseFloat(String(v ?? "")) || 0;
            if (!Array.isArray(items) || items.length === 0 || items.some((i: any) => !(num(i.qty) > 0))) {
                await client.query("ROLLBACK");
                return res.status(400).json({ message: "Keep at least one item, each with a quantity above 0." });
            }
            const old = (await client.query(`SELECT * FROM purchase_order_items WHERE po_id::text = $1`, [id])).rows;
            const amountOf = (i: any) => num(i.amount) || num(i.qty) * num(i.rate);
            const line = (i: any) => ({ name: i.item || i.item_name, qty: num(i.qty), rate: num(i.rate), amount: amountOf(i) });
            const matched = items.map((i: any) => old.find((o) => String(o.id) === String(i.id)));
            const kept = new Set(matched.filter(Boolean).map((o: any) => String(o.id)));

            for (let n = 0; n < items.length; n++) {
                const i = items[n];
                const o = matched[n];
                const values = [i.material_id || o?.material_id || null, i.item || i.item_name, i.description || null,
                i.unit || null, num(i.qty), num(i.rate), round2(amountOf(i)), i.hsn_code || null, i.sac_code || null,
                i.tax_rate ?? i.gst_percentage ?? 18];
                if (o) {
                    await client.query(
                        `UPDATE purchase_order_items SET material_id=$1, item=$2, description=$3, unit=$4, qty=$5, rate=$6,
                            amount=$7, hsn_code=$8, sac_code=$9, gst_percentage=$10, qty_modified=$11 WHERE id::text=$12`,
                        [...values, num(i.qty) !== num(o.original_qty ?? o.qty), String(o.id)]
                    );
                } else {
                    await client.query(
                        `INSERT INTO purchase_order_items
                           (material_id, item, description, unit, qty, rate, amount, hsn_code, sac_code, gst_percentage,
                            original_qty, po_id, qty_modified)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,false)`,
                        [...values, num(i.qty), po.id]
                    );
                }
            }
            const removed = old.filter((o) => !kept.has(String(o.id)));
            if (removed.length > 0) {
                await client.query(`DELETE FROM purchase_order_items WHERE id::text = ANY($1::text[])`,
                    [removed.map((o) => String(o.id))]);
            }

            const total = round2(items.reduce((a: number, i: any) => a + amountOf(i), 0));
            const vendorId = vendor_id || po.vendor_id;
            const vendorName = vendor_name || po.vendor_name;
            await client.query(
                `UPDATE purchase_orders SET subtotal=$1, total=$1, status='draft', vendor_id=$2, vendor_name=$3,
                    delivery_date=$4, shipping_address=$5, payment_terms=$6, updated_at=NOW() WHERE id::text=$7`,
                [total, vendorId, vendorName, delivery_date || null, shippingAddress || null, paymentTerms || null, id]
            );

            const changes = pairChanges([
                ...items.map((i: any, n: number) => ({ before: matched[n] ? line(matched[n]) : null, after: line(i) })),
                ...removed.map((o) => ({ before: line(o), after: null })),
            ]);
            await ensurePoChangeHistoryTable();
            await recordPoChanges(client, { ...po, vendor_name: vendorName }, changes, changeReasons, reason || "", "revise", (req as any).user);
            await client.query("COMMIT");

            // New rates / shop go to Materials Approval, as with a normal revise. Never blocks the save.
            try {
                await submitPoMaterialChangeRequests({
                    po: { id, po_number: po.po_number, project_name: po.project_name },
                    prevShopId: po.vendor_id ? String(po.vendor_id) : null,
                    newShopId: vendorId ? String(vendorId) : null,
                    lines: items.map((i: any, n: number) => ({
                        materialId: i.material_id || matched[n]?.material_id || null,
                        name: String(i.item || i.item_name || ""),
                        prevRate: matched[n] ? num(matched[n].rate) : null,
                        newRate: num(i.rate),
                        reason: reason || null,
                    })),
                    user: (req as any).user,
                });
            } catch (requestErr) {
                console.error("[po-balance] material change requests failed (ignored):", requestErr);
            }
            return res.json({ message: `${po.po_number} updated.`, newPo: { id: po.id, po_number: po.po_number } });
        } catch (err: any) {
            await client.query("ROLLBACK").catch(() => { });
            console.error("Balance PO revise error:", err?.message || err);
            return res.status(500).json({ message: "Failed to save the changes." });
        } finally {
            client.release();
        }
    });

    app.get("/api/purchase-orders/:id/balance", authMiddleware, roles, async (req: Request, res: Response) => {
        try {
            const b = await loadBalance(pool, String(req.params.id));
            if (!b) return res.status(404).json({ message: "Purchase Order not found." });
            return res.json({ items: b.items.map(publicItem), reason: b.reason });
        } catch (err: any) {
            console.error("GET /api/purchase-orders/:id/balance error:", err?.message || err);
            return res.status(500).json({ message: "Failed to work out the balance." });
        }
    });

    app.post("/api/purchase-orders/:id/balance", authMiddleware, roles, async (req: Request, res: Response) => {
        const wanted: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
        const client = await pool.connect();
        const refuse = async (code: number, message: string) => {
            await client.query("ROLLBACK");
            return res.status(code).json({ message });
        };
        try {
            await client.query("BEGIN");
            const first = await loadBalance(client, String(req.params.id));
            if (!first) return await refuse(404, "Purchase Order not found.");
            // One at a time per PO family, so the same balance cannot be used twice.
            await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [first.base]);
            const b = (await loadBalance(client, String(req.params.id)))!;
            if (b.reason) return await refuse(409, b.reason);

            const chosen: { line: any; qty: number }[] = [];
            const seen = new Set<string>();
            for (const w of wanted) {
                const qty = round2(Number(w.qty));
                if (qty === 0) continue;
                const line = b.items.find((l) => l.key === w.key);
                if (!line || seen.has(w.key)) return await refuse(409, "The balance has changed. Please reopen and try again.");
                if (!Number.isFinite(qty) || qty < 0 || qty > line.balanceQty + EPSILON) {
                    return await refuse(422, `${line.row.item}: enter a quantity up to ${line.balanceQty}.`);
                }
                seen.add(w.key);
                chosen.push({ line, qty });
            }
            if (chosen.length === 0) return await refuse(400, "Enter a quantity for at least one item.");

            const prefix = `${b.base}-B`;
            const next = 1 + Math.max(0, ...b.family
                .filter((p) => p.po_number.startsWith(prefix))
                .map((p) => parseInt(p.po_number.slice(prefix.length), 10) || 0));
            const s = b.source;
            const total = round2(chosen.reduce((a, c) => a + c.qty * c.line.rate, 0));
            const newPo = (await client.query(
                `INSERT INTO purchase_orders
                   (po_number, project_id, project_name, vendor_id, vendor_name, subtotal, total, status, requested_by,
                    approval_comments, delivery_date, shipping_address, payment_terms, version_id, version_number)
                 VALUES ($1,$2,$3,$4,$5,$6,$6,'draft',$7,$8,$9,$10,$11,$12,$13) RETURNING id, po_number`,
                [`${prefix}${next}`, s.project_id, s.project_name, s.vendor_id, s.vendor_name, total,
                (req as any).user?.username || s.requested_by, `Created from the balance of ${s.po_number}.`,
                s.delivery_date, s.shipping_address ?? null, s.payment_terms ?? null,
                s.version_id ?? null, s.version_number ?? null]
            )).rows[0];

            for (const { line, qty } of chosen) {
                const r = line.row;
                await client.query(
                    `INSERT INTO purchase_order_items
                       (po_id, material_id, item, description, unit, qty, original_qty, rate, amount,
                        hsn_code, sac_code, qty_modified, gst_percentage)
                     VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,false,$11)`,
                    [newPo.id, r.material_id, r.item, r.description, r.unit, qty, line.rate, round2(qty * line.rate),
                    r.hsn_code, r.sac_code, r.gst_percentage ?? 18]
                );
            }
            // Once split, the parent is only a record. Marking it "revised" (as Revise does) stops
            // it being ordered or counted in the budget a second time.
            await client.query(
                `UPDATE purchase_orders SET status = 'revised', updated_at = NOW()
                  WHERE po_number = $1 AND project_id::text = $2 AND LOWER(status) IN ('draft','pending_approval','rejected')`,
                [b.base, String(s.project_id)]
            );
            await client.query("COMMIT");
            return res.status(201).json({ message: `${newPo.po_number} created.`, newPo });
        } catch (err: any) {
            await client.query("ROLLBACK").catch(() => { });
            console.error("POST /api/purchase-orders/:id/balance error:", err?.message || err);
            return res.status(500).json({ message: "Failed to create the balance PO." });
        } finally {
            client.release();
        }
    });
}