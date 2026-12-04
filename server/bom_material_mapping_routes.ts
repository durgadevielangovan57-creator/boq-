/**
 * BULK MATERIAL → SHOP MAPPING  (isolated, additive)
 * --------------------------------------------------------------------------
 * Lets a user pick several materials (from Excel-imported BOM lines, or from the
 * existing Materials list), choose ONE shop, review the details and submit them
 * for approval.
 *
 * It creates NO new tables and does NOT change the approval workflow:
 *   - every request becomes a normal row in the existing `material_submissions`
 *     table (approved = NULL), so it shows on the existing "Material Submission
 *     Approval" page;
 *   - the existing  POST /api/material-submissions/:id/approve  turns an approved
 *     row into a `materials` row (with the shop, category, subcategory, unit,
 *     rate, HSN and SAC) exactly as it does for every other submission;
 *   - the existing reject route handles rejection; rejected / pending rows never
 *     reach the `materials` table.
 *
 * Endpoints
 *   POST /api/material-mapping/lookup   { names: string[] }
 *        -> existing category / subcategory / unit / HSN / SAC for names that
 *           already exist in material_templates / materials (pre-fill only)
 *   POST /api/material-mapping/submit   { source, shop_id, items[], boq_version_id? }
 *        -> creates pending material_submissions rows
 *
 * `source` (request field) is  "bom_excel"  (lines uploaded through BOM Excel import)  or
 *              "materials_page"  (existing materials mapped to another shop).
 * The row is STORED with material_submissions.source = 'new_material' - the value every
 * existing approval screen / store already understands (the dashboard's approve button
 * only calls /material-submissions/:id/approve for 'new_material', 'submission' and
 * 'generate_bom'). Where it came from is recognisable by boq_item_id (BOM Excel) or
 * previous_material_id (Materials page).
 * Nothing in the BOM / BOQ tables is read or written here.
 */

import type { Express, Request, Response } from "express";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { authMiddleware } from "./middleware";

/** value stored in material_submissions.source (see header note) */
const DB_SOURCE = "new_material";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const str = (v: unknown) => {
    const t = String(v ?? "").trim();
    return t === "" ? null : t;
};

type SubmitItem = {
    name?: string;
    unit?: string;
    rate?: number | string;
    category?: string;
    subcategory?: string;
    hsn_code?: string;
    sac_code?: string;
    template_id?: string | null;
    material_id?: string | null; // existing material (materials_page)
    boq_item_id?: string | null;
    brandname?: string;
    modelnumber?: string;
    product?: string;
    technicalspecification?: string;
};

export async function registerBomMaterialMappingRoutes(app: Express): Promise<void> {
    // An earlier version stored source = 'bom_excel' / 'materials_page', which the dashboard's
    // Approve button could not process (the request stayed pending). Convert any such rows once.
    try {
        const fix = await query(
            `UPDATE material_submissions SET source = 'new_material'
              WHERE source IN ('bom_excel', 'materials_page')`,
        );
        if (fix.rowCount) console.log(`[material-mapping] repaired ${fix.rowCount} pending submission(s)`);
    } catch (e: any) {
        console.warn("[material-mapping] source repair skipped:", e?.message || e);
    }

    /* ---------------------------------------------------------------- lookup */
    app.post("/api/material-mapping/lookup", authMiddleware, async (req: Request, res: Response) => {
        try {
            const names: string[] = Array.isArray(req.body?.names)
                ? Array.from(new Set(req.body.names.map((n: any) => norm(n)).filter(Boolean))).slice(0, 3000) as string[]
                : [];
            const matches: Record<string, any> = {};
            if (names.length === 0) return res.json({ matches });

            // 1. material templates (the master list)
            const t = await query(
                `SELECT id::text AS id, name, category, subcategory, unit, hsn_code, sac_code
                   FROM material_templates
                  WHERE LOWER(TRIM(name)) = ANY($1::text[])`,
                [names],
            );
            for (const r of t.rows) {
                const k = norm(r.name);
                if (matches[k]) continue;
                matches[k] = {
                    template_id: r.id,
                    category: r.category || "",
                    subcategory: r.subcategory || "",
                    unit: r.unit || "",
                    hsn_code: r.hsn_code || "",
                    sac_code: r.sac_code || "",
                };
            }

            // 2. already-approved materials (fills any gaps the template left)
            const m = await query(
                `SELECT name, category, subcategory, unit, hsn_code, sac_code, template_id::text AS template_id
                   FROM materials
                  WHERE LOWER(TRIM(name)) = ANY($1::text[]) AND COALESCE(disabled, false) = false
                    AND NOT EXISTS (SELECT 1 FROM archive_records ar
                         WHERE ar.module = 'materials' AND ar.origin_id = materials.id::text
                           AND ar.status IN ('archived', 'trashed'))
                  ORDER BY created_at DESC`,
                [names],
            );
            for (const r of m.rows) {
                const k = norm(r.name);
                const cur = matches[k] || (matches[k] = { template_id: r.template_id || null, category: "", subcategory: "", unit: "", hsn_code: "", sac_code: "" });
                if (!cur.category && r.category) cur.category = r.category;
                if (!cur.subcategory && r.subcategory) cur.subcategory = r.subcategory;
                if (!cur.unit && r.unit) cur.unit = r.unit;
                if (!cur.hsn_code && r.hsn_code) cur.hsn_code = r.hsn_code;
                if (!cur.sac_code && r.sac_code) cur.sac_code = r.sac_code;
                if (!cur.template_id && r.template_id) cur.template_id = r.template_id;
            }
            res.json({ matches });
        } catch (err: any) {
            console.error("[material-mapping] lookup failed:", err?.message || err);
            res.status(500).json({ message: "Could not look up existing material details" });
        }
    });

    /* ---------------------------------------------------------------- submit */
    app.post("/api/material-mapping/submit", authMiddleware, async (req: Request, res: Response) => {
        try {
            const source = req.body?.source === "materials_page" ? "materials_page" : "bom_excel";
            const shopId = String(req.body?.shop_id || "").trim();
            const boqVersionId = str(req.body?.boq_version_id);
            const items: SubmitItem[] = Array.isArray(req.body?.items) ? req.body.items : [];

            if (!shopId) return res.status(400).json({ message: "Please select a shop." });
            if (items.length === 0) return res.status(400).json({ message: "Select at least one material." });
            if (items.length > 2000) return res.status(400).json({ message: "Too many materials in one request (max 2000)." });

            const shopRes = await query(`SELECT id::text AS id, name FROM shops WHERE id::text = $1`, [shopId]);
            if (shopRes.rows.length === 0) return res.status(404).json({ message: "Selected shop was not found." });
            const shopName: string = shopRes.rows[0].name;
            const userId = (req as any).user?.id;

            const created: { id: string; name: string }[] = [];
            const skipped: { name: string; reason: string }[] = [];
            const seenInRequest = new Set<string>();

            for (const it of items) {
                let name = str(it.name);
                let unit = str(it.unit);
                let category = str(it.category);
                let subcategory = str(it.subcategory);
                let hsn = str(it.hsn_code);
                let sac = str(it.sac_code);
                let brand = str(it.brandname);
                let model = str(it.modelnumber);
                let product = str(it.product);
                let spec = str(it.technicalspecification);
                let image: string | null = null;
                let templateId: string | null = null;
                let previousMaterialId: string | null = null;

                // Existing material: reuse its details instead of re-entering them.
                if (source === "materials_page") {
                    const mid = String(it.material_id || "").trim();
                    if (!UUID_RE.test(mid)) { skipped.push({ name: name || "(unknown)", reason: "Not a valid material" }); continue; }
                    const mr = await query(
                        `SELECT m.*, mt.hsn_code AS t_hsn, mt.sac_code AS t_sac
                           FROM materials m LEFT JOIN material_templates mt ON mt.id = m.template_id
                          WHERE m.id = $1`,
                        [mid],
                    );
                    if (mr.rows.length === 0) { skipped.push({ name: name || mid, reason: "Material not found" }); continue; }
                    const m = mr.rows[0];
                    previousMaterialId = mid;
                    name = name || str(m.name);
                    unit = unit || str(m.unit);
                    category = category || str(m.category);
                    subcategory = subcategory || str(m.subcategory);
                    hsn = hsn || str(m.hsn_code) || str(m.t_hsn);
                    sac = sac || str(m.sac_code) || str(m.t_sac);
                    brand = brand || str(m.brandname);
                    model = model || str(m.modelnumber);
                    product = product || str(m.product);
                    spec = spec || str(m.technicalspecification);
                    image = str(m.image);
                    templateId = m.template_id ? String(m.template_id) : null;
                } else if (it.template_id && UUID_RE.test(String(it.template_id))) {
                    // only trust a template link that really exists
                    const tr = await query(`SELECT id::text AS id FROM material_templates WHERE id = $1`, [it.template_id]);
                    if (tr.rows.length) templateId = tr.rows[0].id;
                }

                if (!name) { skipped.push({ name: "(no name)", reason: "Material name is missing" }); continue; }

                const rate = Number(it.rate);
                if (!Number.isFinite(rate) || rate < 0) { skipped.push({ name, reason: "Rate must be a valid number" }); continue; }

                const dupKey = norm(name);
                if (seenInRequest.has(dupKey)) { skipped.push({ name, reason: "Listed twice in this request" }); continue; }
                seenInRequest.add(dupKey);

                // Already a material of this shop?
                const inShop = await query(
                    `SELECT 1 FROM materials
                      WHERE shop_id::text = $1 AND LOWER(TRIM(name)) = $2 AND COALESCE(disabled, false) = false
                        AND NOT EXISTS (SELECT 1 FROM archive_records ar
                         WHERE ar.module = 'materials' AND ar.origin_id = materials.id::text
                           AND ar.status IN ('archived', 'trashed'))
                      LIMIT 1`,
                    [shopId, dupKey],
                );
                if (inShop.rows.length) { skipped.push({ name, reason: `Already a material of ${shopName}` }); continue; }

                // Already waiting for approval for this shop?
                const pending = await query(
                    `SELECT 1 FROM material_submissions
                      WHERE approved IS NULL AND shop_id::text = $1
                        AND LOWER(TRIM(COALESCE(material_name, ''))) = $2
                      LIMIT 1`,
                    [shopId, dupKey],
                );
                if (pending.rows.length) { skipped.push({ name, reason: "Already pending approval for this shop" }); continue; }

                const id = randomUUID();
                await query(
                    `INSERT INTO material_submissions
                       (id, template_id, shop_id, rate, unit, category, subcategory, product, brandname, modelnumber,
                        technicalspecification, image, hsn_code, sac_code, submitted_by, submitted_at, approved,
                        source, previous_material_id, material_name, requested_shop_name, boq_item_id, boq_version_id)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW(),NULL,$16,$17,$18,$19,$20,$21)`,
                    [
                        id, templateId, shopId, rate, unit, category, subcategory, product, brand, model,
                        spec, image, hsn, sac, userId,
                        DB_SOURCE, previousMaterialId, name, shopName,
                        source === "bom_excel" ? str(it.boq_item_id) : null,
                        source === "bom_excel" ? boqVersionId : null,
                    ],
                );
                created.push({ id, name });
            }

            res.status(created.length ? 201 : 200).json({
                created: created.length,
                skipped,
                submissions: created,
                message: created.length
                    ? `${created.length} material(s) submitted for approval${skipped.length ? `, ${skipped.length} skipped` : ""}.`
                    : "Nothing was submitted.",
            });
        } catch (err: any) {
            console.error("[material-mapping] submit failed:", err?.message || err);
            res.status(500).json({ message: "Could not submit the materials for approval" });
        }
    });
}