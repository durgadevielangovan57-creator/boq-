/**
 * ADMIN-ONLY: change Category / Subcategory of existing BOM products & materials
 * (isolated, additive).
 * --------------------------------------------------------------------------
 *   POST /api/admin/bom-classification/apply
 *     { category, subcategory, targets: [{ type: "product"|"material", id, boqItemIds?: string[] }] }
 *
 * Only role "admin" may call it (requireRole("admin") — checked on the server, the UI
 * check is just cosmetic). It creates no tables and changes no existing route.
 *
 * What it writes (labels only — never rates, quantities, shops, totals or approvals):
 *   product  -> products.category / products.subcategory           (same columns the existing
 *                                                                    "edit product" screen writes)
 *   material -> material_templates.category / subcategory of its master material, and the
 *               materials rows linked to that template (same cascade the existing
 *               PUT /api/material-templates/:id performs); a material with no template
 *               updates just its own row
 *   BOM copy -> the stored copy of the classification inside the SELECTED boq_items rows
 *               (table_data) so the open BOM shows it immediately and a later normal save
 *               cannot bring the old value back. Rows that were not selected are untouched.
 *
 * Safety:
 *  - category + subcategory must exist in the existing master tables, the subcategory must
 *    belong to the category, and neither may be archived/trashed;
 *  - ids are validated (UUID) and looked up; unknown ids are reported, never guessed;
 *  - targets are de-duplicated; rows whose value is already identical are not rewritten;
 *  - everything runs in ONE transaction: all-or-nothing.
 */

import type { Express, Request, Response } from "express";
import { pool } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { logActivity } from "./audit";
import {
    applyClassificationToTableData,
    isUuid,
    parseTd,
} from "../shared/bomClassification";

const MAX_TARGETS = 500;
const norm = (s: unknown) => String(s ?? "").trim();

type RawTarget = { type?: string; id?: string; boqItemIds?: string[] };

export async function registerAdminBomClassificationRoutes(app: Express): Promise<void> {
    // Current MASTER category/subcategory of the given products / materials (read-only,
    // two small indexed lookups by id). Used by the dialog so it shows the real saved value.
    app.post(
        "/api/admin/bom-classification/current",
        authMiddleware,
        requireRole("admin"),
        async (req: Request, res: Response) => {
            if (req.user?.role !== "admin") {
                res.status(403).json({ message: "Forbidden: Admin only" });
                return;
            }
            try {
                const pick = (v: unknown) =>
                    Array.from(new Set((Array.isArray(v) ? v : []).map((x) => norm(x).toLowerCase()).filter(isUuid))).slice(0, MAX_TARGETS * 4);
                const pIds = pick(req.body?.productIds);
                const mIds = pick(req.body?.materialIds);
                const [p, m] = await Promise.all([
                    pIds.length
                        ? pool.query(`SELECT id::text AS id, category, subcategory FROM products WHERE id = ANY($1::uuid[])`, [pIds])
                        : Promise.resolve({ rows: [] as any[] }),
                    mIds.length
                        ? pool.query(`SELECT id::text AS id, category, subcategory FROM materials WHERE id = ANY($1::uuid[])`, [mIds])
                        : Promise.resolve({ rows: [] as any[] }),
                ]);
                res.json({ products: p.rows, materials: m.rows });
            } catch (err) {
                console.error("/api/admin/bom-classification/current error", err);
                res.status(500).json({ message: "Failed to load current categories." });
            }
        },
    );

    app.post(
        "/api/admin/bom-classification/apply",
        authMiddleware,
        requireRole("admin"),
        async (req: Request, res: Response) => {
            // Defence in depth: requireRole may let a custom-role grant through; this feature is
            // strictly for the Admin login role.
            if (req.user?.role !== "admin") {
                res.status(403).json({ message: "Forbidden: Admin only" });
                return;
            }

            const category = norm(req.body?.category);
            const subcategory = norm(req.body?.subcategory);
            const rawTargets: RawTarget[] = Array.isArray(req.body?.targets) ? req.body.targets : [];

            if (!category || !subcategory) {
                res.status(400).json({ message: "Both category and subcategory are required." });
                return;
            }
            if (rawTargets.length === 0) {
                res.status(400).json({ message: "Select at least one product or material." });
                return;
            }
            if (rawTargets.length > MAX_TARGETS) {
                res.status(400).json({ message: `Too many selections (max ${MAX_TARGETS}).` });
                return;
            }

            // ---- normalise + de-duplicate targets -------------------------------------
            const productIds = new Set<string>();
            const materialIds = new Set<string>();
            const boqRefs = new Map<string, { productIds: Set<string>; materialIds: Set<string> }>();
            const invalid: string[] = [];
            for (const t of rawTargets) {
                const id = norm(t?.id);
                const type = t?.type;
                if ((type !== "product" && type !== "material") || !isUuid(id)) {
                    invalid.push(id || "(empty)");
                    continue;
                }
                (type === "product" ? productIds : materialIds).add(id.toLowerCase());
                for (const bid of Array.isArray(t.boqItemIds) ? t.boqItemIds : []) {
                    const b = norm(bid);
                    if (!b || b.length > 100) continue;
                    if (!boqRefs.has(b)) boqRefs.set(b, { productIds: new Set(), materialIds: new Set() });
                    (type === "product" ? boqRefs.get(b)!.productIds : boqRefs.get(b)!.materialIds).add(id.toLowerCase());
                }
            }
            if (productIds.size === 0 && materialIds.size === 0) {
                res.status(400).json({ message: "None of the selected records have a valid id.", invalid });
                return;
            }

            const client = await pool.connect();
            try {
                await client.query("BEGIN");

                // ---- validate against the existing master data ------------------------
                const catRes = await client.query(
                    `SELECT name FROM material_categories WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
                    [category],
                );
                if (catRes.rows.length === 0) {
                    await client.query("ROLLBACK");
                    res.status(400).json({ message: `Category "${category}" does not exist.` });
                    return;
                }
                const subRes = await client.query(
                    `SELECT id::text AS id, name, category FROM material_subcategories
                      WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND LOWER(TRIM(category)) = LOWER(TRIM($2)) LIMIT 1`,
                    [subcategory, category],
                );
                if (subRes.rows.length === 0) {
                    await client.query("ROLLBACK");
                    res.status(400).json({ message: `Subcategory "${subcategory}" does not belong to category "${category}".` });
                    return;
                }
                const canonCategory: string = catRes.rows[0].name;
                const canonSub: string = subRes.rows[0].name;

                const { archiveService } = await import("./archive_service");
                const [archCats, trashCats, archSubs, trashSubs] = await Promise.all([
                    archiveService.getArchivedItemIds("categories"),
                    archiveService.getTrashedItemIds("categories"),
                    archiveService.getArchivedItemIds("subcategories"),
                    archiveService.getTrashedItemIds("subcategories"),
                ]);
                if (archCats.includes(canonCategory) || trashCats.includes(canonCategory)
                    || archSubs.includes(subRes.rows[0].id) || trashSubs.includes(subRes.rows[0].id)) {
                    await client.query("ROLLBACK");
                    res.status(400).json({ message: "The selected category or subcategory is archived or deleted." });
                    return;
                }

                // ---- products ---------------------------------------------------------
                const notFound: string[] = [];
                let productsUpdated = 0;
                let productsUnchanged = 0;
                const foundProductIds = new Set<string>();
                if (productIds.size > 0) {
                    const found = await client.query(
                        `SELECT id::text AS id, category, subcategory FROM products WHERE id = ANY($1::uuid[]) FOR UPDATE`,
                        [Array.from(productIds)],
                    );
                    for (const r of found.rows) foundProductIds.add(String(r.id).toLowerCase());
                    Array.from(productIds).forEach((id) => { if (!foundProductIds.has(id)) notFound.push(id); });
                    const upd = await client.query(
                        `UPDATE products SET category = $1, subcategory = $2
                          WHERE id = ANY($3::uuid[])
                            AND (category IS DISTINCT FROM $1 OR subcategory IS DISTINCT FROM $2)`,
                        [canonCategory, canonSub, Array.from(foundProductIds)],
                    );
                    productsUpdated = upd.rowCount || 0;
                    productsUnchanged = foundProductIds.size - productsUpdated;
                }

                // ---- materials (+ their master template and linked rows) --------------
                let materialsUpdated = 0;
                let templatesUpdated = 0;
                const foundMaterialIds = new Set<string>();
                if (materialIds.size > 0) {
                    const found = await client.query(
                        `SELECT id::text AS id, template_id::text AS template_id FROM materials
                          WHERE id = ANY($1::uuid[]) FOR UPDATE`,
                        [Array.from(materialIds)],
                    );
                    const templateIds = new Set<string>();
                    for (const r of found.rows) {
                        foundMaterialIds.add(String(r.id).toLowerCase());
                        if (r.template_id) templateIds.add(String(r.template_id));
                    }
                    Array.from(materialIds).forEach((id) => { if (!foundMaterialIds.has(id)) notFound.push(id); });

                    if (templateIds.size > 0) {
                        const tUpd = await client.query(
                            `UPDATE material_templates SET category = $1, subcategory = $2, updated_at = NOW()
                              WHERE id = ANY($3::uuid[])
                                AND (category IS DISTINCT FROM $1 OR subcategory IS DISTINCT FROM $2)`,
                            [canonCategory, canonSub, Array.from(templateIds)],
                        );
                        templatesUpdated = tUpd.rowCount || 0;
                    }
                    const mUpd = await client.query(
                        `UPDATE materials SET category = $1, subcategory = $2
                          WHERE (id = ANY($3::uuid[]) OR template_id = ANY($4::uuid[]))
                            AND (category IS DISTINCT FROM $1 OR subcategory IS DISTINCT FROM $2)`,
                        [canonCategory, canonSub, Array.from(foundMaterialIds), Array.from(templateIds)],
                    );
                    materialsUpdated = mUpd.rowCount || 0;
                }

                // ---- stored copy inside the selected BOM rows ------------------------
                const updatedBoqItemIds: string[] = [];
                if (boqRefs.size > 0) {
                    const rows = await client.query(
                        `SELECT id, table_data FROM boq_items WHERE id = ANY($1::text[]) FOR UPDATE`,
                        [Array.from(boqRefs.keys())],
                    );
                    for (const row of rows.rows) {
                        const refs = boqRefs.get(String(row.id));
                        if (!refs) continue;
                        const td = parseTd(row.table_data);
                        // Only ids that were validated above are applied; each product id is
                        // matched against td.product_id inside the helper.
                        const mats = new Set<string>(Array.from(refs.materialIds).filter((m) => foundMaterialIds.has(m)));
                        let changed = false;
                        for (const pid of Array.from(refs.productIds)) {
                            if (!foundProductIds.has(pid)) continue;
                            if (applyClassificationToTableData(td, { productId: pid }, canonCategory, canonSub)) changed = true;
                        }
                        if (mats.size > 0 && applyClassificationToTableData(td, { materialIds: mats }, canonCategory, canonSub)) changed = true;
                        if (changed) {
                            await client.query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(td), row.id]);
                            updatedBoqItemIds.push(String(row.id));
                        }
                    }
                }

                await client.query("COMMIT");

                logActivity({
                    userId: req.user?.id,
                    username: req.user?.username,
                    role: req.user?.role,
                    action: "UPDATE",
                    module: "BOM_CLASSIFICATION",
                    page: "Generate BOM",
                    details: `Admin set category "${canonCategory}" / subcategory "${canonSub}" on ${foundProductIds.size} product(s) and ${foundMaterialIds.size} material(s)`,
                    afterData: { category: canonCategory, subcategory: canonSub, products: Array.from(foundProductIds), materials: Array.from(foundMaterialIds) },
                    ipAddress: req.ip,
                    userAgent: req.headers["user-agent"] as string | undefined,
                }).catch(() => { /* audit is best-effort */ });

                res.json({
                    success: true,
                    category: canonCategory,
                    subcategory: canonSub,
                    products: { requested: productIds.size, found: foundProductIds.size, updated: productsUpdated, unchanged: productsUnchanged },
                    materials: { requested: materialIds.size, found: foundMaterialIds.size, rowsUpdated: materialsUpdated, templatesUpdated },
                    foundProductIds: Array.from(foundProductIds),
                    foundMaterialIds: Array.from(foundMaterialIds),
                    notFound,
                    invalid,
                    updatedBoqItemIds,
                });
            } catch (err) {
                try { await client.query("ROLLBACK"); } catch { /* ignore */ }
                console.error("/api/admin/bom-classification/apply error", err);
                res.status(500).json({ message: "Failed to update category/subcategory. No changes were saved." });
            } finally {
                client.release();
            }
        },
    );
}