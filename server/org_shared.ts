/**
 * SHARED CATALOG: lets the super-admin give a company access to the ORIGINAL BOQ
 * categories / shops / materials / products WITHOUT copying a single row.
 *
 *  - The only thing stored per company is a tiny flag row in `org_shared_catalog`
 *    (organization_id + kind). Max 4 rows per company, no matter how much data exists.
 *  - The company screens show: the company's OWN rows + the shared original rows.
 *  - Shared rows are READ-ONLY for the company (they use UUID ids, and the company
 *    edit/delete routes only accept numeric ids, so they can never change the original).
 *  - Things the company creates are saved in its own org_* tables, under its own
 *    organization_id, exactly as before. They are never visible to other companies.
 *  - Removing the share deletes only the flag row. Company-created data is untouched,
 *    and the original data is untouched.
 *  - Original tables are read inside `BEGIN READ ONLY`: the database refuses any write.
 *  - Every function fails safe: on any error it returns "nothing shared", so the
 *    existing company screens keep working exactly as they did before.
 */
import { pool } from "./db/client";
import { ensureOwnTemplatesTable } from "./org_templates";

export const SHARE_KINDS = ["categories", "shops", "materials", "products", "templates", "boq_templates", "bom_templates", "vendor_categories"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

let tableReady: Promise<boolean> | null = null;
export function ensureSharedTable(): Promise<boolean> {
    if (!tableReady) {
        tableReady = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_shared_catalog (
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           kind TEXT NOT NULL,
           assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           PRIMARY KEY (organization_id, kind)
         )`,
            )
            // tables created by the earlier version had a CHECK that only allowed 4 kinds: drop it (our own table only)
            .then(() => pool.query(`ALTER TABLE org_shared_catalog DROP CONSTRAINT IF EXISTS org_shared_catalog_kind_check`))
            .then(() => true)
            .catch((err) => {
                console.error("[org-shared] could not create org_shared_catalog:", err?.message ?? err);
                tableReady = null;
                return false;
            });
    }
    return tableReady;
}

export async function assignedKinds(orgId: number): Promise<Set<ShareKind>> {
    try {
        if (!(await ensureSharedTable())) return new Set();
        const r = await pool.query(`SELECT kind FROM org_shared_catalog WHERE organization_id = $1`, [orgId]);
        return new Set(r.rows.map((x: any) => x.kind as ShareKind));
    } catch {
        return new Set();
    }
}

const pick = (row: Record<string, any>, ...names: string[]) => {
    for (const n of names) {
        const hit = Object.keys(row).find((k) => k.toLowerCase() === n.toLowerCase());
        if (hit && row[hit] != null && row[hit] !== "") return row[hit];
    }
    return null;
};
/** Original materials have an `approved` flag; only approved ones may be shared (pending ones are not final). */
const isApproved = (row: Record<string, any>) => {
    const has = Object.keys(row).some((k) => k.toLowerCase() === "approved");
    return !has || pick(row, "approved") === true;
};
const str = (v: unknown) => (v == null ? "" : String(v).trim());
const lc = (v: unknown) => str(v).toLowerCase();

/** SELECT-only read of an original table, enforced by the database (READ ONLY transaction).
 *  Heavy columns (image, attributes) are dropped so big pictures are never loaded. */
async function readOriginal(table: string): Promise<Record<string, any>[]> {
    const client = await pool.connect();
    try {
        await client.query("BEGIN READ ONLY");
        const ok = await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`]);
        const rows = ok.rows[0]?.ok ? (await client.query(`SELECT (to_jsonb(t) - 'image' - 'attributes' - 'categories') AS r FROM ${table} t`)).rows.map((x: any) => x.r) : [];
        await client.query("COMMIT");
        return rows;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

/** Single read-only SQL (SELECT) run in a READ ONLY transaction. */
export async function readSql(sql: string, params: any[] = []): Promise<any[]> {
    const client = await pool.connect();
    try {
        await client.query("BEGIN READ ONLY");
        const r = await client.query(sql, params);
        await client.query("COMMIT");
        return r.rows;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}

async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
        return await fn();
    } catch (err: any) {
        console.error("[org-shared] read failed, showing company data only:", err?.message ?? err);
        return fallback;
    }
}

/** Category names (top level), merged with the company's own, no duplicates, A-Z. */
export async function mergeCategoryNames(orgId: number, own: string[]): Promise<string[]> {
    if (!(await assignedKinds(orgId)).has("categories")) return own;
    return safe(async () => {
        const seen = new Set(own.map(lc));
        const out = [...own];
        for (const row of await readOriginal("material_categories")) {
            const n = str(pick(row, "name"));
            if (n && !seen.has(lc(n))) {
                seen.add(lc(n));
                out.push(n);
            }
        }
        return out.sort((a, b) => a.localeCompare(b));
    }, own);
}

/** Subcategories as [{id,name,category}] for the admin list. */
export async function mergeSubcategoryRows(orgId: number, own: any[]): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("categories")) return own;
    return safe(async () => {
        const seen = new Set(own.map((r) => `${lc(r.category)}|${lc(r.name)}`));
        const out = [...own];
        let i = 0;
        for (const row of await readOriginal("material_subcategories")) {
            const name = str(pick(row, "name"));
            const category = str(pick(row, "category"));
            const k = `${lc(category)}|${lc(name)}`;
            if (name && category && !seen.has(k)) {
                seen.add(k);
                out.push({ id: `shared-${str(pick(row, "id")) || i}`, name, category, shared: true });
            }
            i++;
        }
        return out.sort((a, b) => `${a.category}|${a.name}`.localeCompare(`${b.category}|${b.name}`));
    }, own);
}

/** Subcategory names for one category, merged. */
export async function mergeSubcategoryNames(orgId: number, category: string, own: string[]): Promise<string[]> {
    if (!(await assignedKinds(orgId)).has("categories")) return own;
    return safe(async () => {
        const seen = new Set(own.map(lc));
        const out = [...own];
        for (const row of await readOriginal("material_subcategories")) {
            if (lc(pick(row, "category")) !== lc(category)) continue;
            const n = str(pick(row, "name"));
            if (n && !seen.has(lc(n))) {
                seen.add(lc(n));
                out.push(n);
            }
        }
        return out.sort((a, b) => a.localeCompare(b));
    }, own);
}

export async function mergeShops(orgId: number, own: any[]): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("shops")) return own;
    return safe(async () => {
        const seen = new Set(own.map((r) => lc(r.name)));
        const out = [...own];
        for (const row of await readOriginal("shops")) {
            if (pick(row, "disabled") === true) continue;
            const name = str(pick(row, "name"));
            if (!name || seen.has(lc(name))) continue; // company's own shop with same name wins
            seen.add(lc(name));
            out.push({
                id: str(pick(row, "id")),
                name,
                location: str(pick(row, "location")),
                contactNumber: str(pick(row, "contactNumber")),
                city: str(pick(row, "city")),
                email: "",
                gstNo: str(pick(row, "gstNo")),
                vendor_category: str(pick(row, "vendor_category")),
                vendorCategory: str(pick(row, "vendor_category")),
                contactPerson: "",
                disabled: false,
                created_at: pick(row, "created_at"),
                shared: true,
            });
        }
        return out;
    }, own);
}

/** Company's own vendor categories + shared original ones (same name -> the company's own wins). */
export async function mergeVendorCategories(orgId: number, own: any[]): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("vendor_categories")) return own;
    return safe(async () => {
        const seen = new Set(own.map((r) => lc(r.name)));
        const out = [...own];
        for (const row of await readOriginal("vendor_categories")) {
            const name = str(pick(row, "name"));
            if (!name || seen.has(lc(name))) continue;
            seen.add(lc(name));
            out.push({ id: str(pick(row, "id")), name, description: str(pick(row, "description")), created_at: pick(row, "created_at"), shared: true });
        }
        return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }, own);
}

export async function mergeMaterials(orgId: number, own: any[]): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("materials")) return own;
    return safe(async () => {
        const seen = new Set(own.map((r) => `${lc(r.name)}|${lc(r.code)}`));
        const shopName = new Map<string, string>();
        for (const s of await readOriginal("shops")) shopName.set(str(pick(s, "id")), str(pick(s, "name")));
        const out = [...own];
        for (const row of await readOriginal("materials")) {
            if (pick(row, "disabled") === true || !isApproved(row)) continue;
            const name = str(pick(row, "name"));
            const code = str(pick(row, "code"));
            const k = `${lc(name)}|${lc(code)}`;
            if (!name || seen.has(k)) continue; // company's own material with same name+code wins
            seen.add(k);
            const shopId = str(pick(row, "shop_id"));
            const cat = str(pick(row, "category"));
            const sub = str(pick(row, "subCategory"));
            const brand = str(pick(row, "brandName"));
            const spec = str(pick(row, "technicalSpecification"));
            out.push({
                id: str(pick(row, "id")),
                name,
                code,
                rate: Number(pick(row, "rate") ?? 0) || 0,
                unit: str(pick(row, "unit")),
                category: cat,
                category_name: cat,
                subcategory: sub,
                subCategory: sub,
                subcategory_name: sub,
                shopId,
                shop_id: shopId,
                shop_name: shopName.get(shopId) ?? "",
                brandname: brand,
                brandName: brand,
                technicalspecification: spec,
                technicalSpecification: spec,
                gstPercent: 18,
                // flags / limits of the original material, read-only (used by "Project Pricing Only" and vendor filters)
                is_project_pricing: pick(row, "is_project_pricing") === true,
                isProjectPricing: pick(row, "is_project_pricing") === true,
                vendor_category: str(pick(row, "vendor_category")),
                vendorCategory: str(pick(row, "vendor_category")),
                min_quantity: pick(row, "min_quantity"),
                max_quantity: pick(row, "max_quantity"),
                disabled: false,
                created_at: pick(row, "created_at"),
                shared: true,
            });
        }
        return out;
    }, own);
}

/** Ids of original products that are archived or in the trash (hidden in the original app too). */
async function hiddenProductIds(): Promise<Set<string>> {
    try {
        const { archiveService } = await import("./archive_service");
        const [a, t] = await Promise.all([archiveService.getArchivedItemIds("products"), archiveService.getTrashedItemIds("products")]);
        return new Set([...a, ...t].map(String));
    } catch {
        return new Set();
    }
}

/**
 * Shared products = original products that have at least one saved configuration
 * (step11_products). A product with no configuration has no materials/rates, so it
 * would be useless in a BOM and is left out.
 */
export async function mergeProducts(orgId: number, own: any[]): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("products")) return own;
    return safe(async () => {
        const seen = new Set(own.map((r) => lc(r.name)));
        const out = [...own];
        const hidden = await hiddenProductIds();
        const cost = new Map<string, number>();
        for (const r of await readSql(
            `SELECT DISTINCT ON (product_id) product_id::text AS pid, total_cost::float AS total_cost
         FROM step11_products ORDER BY product_id, updated_at DESC NULLS LAST`,
        )) {
            cost.set(r.pid, Number(r.total_cost) || 0);
        }
        for (const row of await readOriginal("products")) {
            const id = str(pick(row, "id"));
            if (!cost.has(id) || hidden.has(id)) continue; // not configured, or archived/trashed
            const name = str(pick(row, "name"));
            if (!name || seen.has(lc(name))) continue;
            seen.add(lc(name));
            const cat = str(pick(row, "category"));
            const sub = str(pick(row, "subcategory"));
            out.push({
                id,
                name,
                code: str(pick(row, "code")),
                category: cat,
                category_name: cat,
                subcategory: sub,
                subcategory_name: sub,
                unit: "sqft",
                base_rate: cost.get(id) ?? 0,
                description: str(pick(row, "description")),
                hsn_code: pick(row, "hsn_code"),
                sac_code: pick(row, "sac_code"),
                tax_code_type: pick(row, "tax_code_type"),
                tax_code_value: pick(row, "tax_code_value"),
                items: [],
                created_at: pick(row, "created_at"),
                shared: true,
            });
        }
        return out;
    }, own);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Product DETAIL lookups for shared products (what the BOM / Manage Product screens call).
 * Returns the same JSON the original server returns, or null when this request is not
 * for a shared product (then the company route behaves exactly as before).
 *   GET /products/<uuid>               -> { product }
 *   GET /step11-products/<uuid>        -> { configurations: [{ product, items }] }
 *   GET /step11-products/config/<uuid> -> { product, items }
 * Only saved (approved) configurations are served, never drafts.
 */
export async function sharedProductRead(orgId: number, path: string): Promise<object | null> {
    const m =
        path.match(/^\/products\/([^/]+)$/) ||
        path.match(/^\/step11-products\/config\/([^/]+)$/) ||
        path.match(/^\/step11-products\/([^/]+)$/);
    if (!m || !UUID.test(m[1])) return null;
    if (!(await assignedKinds(orgId)).has("products")) return null;
    const id = m[1];
    const kind = path.startsWith("/products/") ? "product" : path.startsWith("/step11-products/config/") ? "config" : "configs";

    return safe(async () => {
        const hidden = await hiddenProductIds();
        if (kind === "product") {
            if (hidden.has(id)) return null;
            const rows = await readSql(
                `SELECT p.*, s.name AS subcategory_name, c.name AS category_name
           FROM products p
           LEFT JOIN (
             SELECT DISTINCT ON (LOWER(TRIM(name))) name, category FROM material_subcategories
              ORDER BY LOWER(TRIM(name)), (CASE WHEN category = 'Demolishing' THEN 1 ELSE 0 END) ASC, created_at DESC
           ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name))
           LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
          WHERE p.id = $1
            AND EXISTS (SELECT 1 FROM step11_products x WHERE x.product_id = p.id)`,
                [id],
            );
            return rows[0] ? { product: rows[0] } : null;
        }
        if (kind === "config") {
            const cfg = (
                await readSql(
                    `SELECT s.*, pr.name AS live_product_name, COALESCE(pr.name, s.product_name) AS product_name
             FROM step11_products s LEFT JOIN products pr ON s.product_id = pr.id
            WHERE s.id = $1 AND pr.id IS NOT NULL`,
                    [id],
                )
            )[0];
            if (!cfg || hidden.has(String(cfg.product_id))) return null;
            const fb =
                (
                    await readSql(
                        `SELECT required_unit_type, base_required_qty, wastage_pct_default, description
               FROM product_step3_config WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1`,
                        [String(cfg.product_id)],
                    ).catch(() => [])
                )[0] ?? { required_unit_type: "Sqft", base_required_qty: 100, wastage_pct_default: 0, description: null };
            cfg.required_unit_type = cfg.required_unit_type || fb.required_unit_type || "Sqft";
            cfg.base_required_qty = cfg.base_required_qty || fb.base_required_qty || 100;
            cfg.wastage_pct_default = cfg.wastage_pct_default || fb.wastage_pct_default || 0;
            cfg.description = cfg.description || fb.description;
            const items = await readSql(`SELECT * FROM step11_product_items WHERE step11_product_id = $1`, [id]);
            return { product: cfg, items };
        }
        // kind === "configs": all saved configurations of one product
        if (hidden.has(id)) return null;
        const exists = await readSql(`SELECT 1 FROM products WHERE id = $1`, [id]);
        if (!exists[0]) return null;
        const cfgs = await readSql(
            `SELECT s.*, pr.name AS live_product_name, COALESCE(pr.name, s.product_name) AS product_name, 'approved' AS status
         FROM step11_products s LEFT JOIN products pr ON s.product_id = pr.id
        WHERE s.product_id = $1 ORDER BY s.updated_at DESC`,
            [id],
        );
        if (cfgs.length === 0) return null;
        const fb =
            (
                await readSql(
                    `SELECT required_unit_type, base_required_qty, wastage_pct_default, description
             FROM product_step3_config WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1`,
                    [id],
                ).catch(() => [])
            )[0] ?? { required_unit_type: "Sqft", base_required_qty: 100, wastage_pct_default: 0, description: null };
        const items = await readSql(`SELECT * FROM step11_product_items WHERE step11_product_id = ANY($1::uuid[])`, [
            cfgs.map((c: any) => c.id),
        ]);
        const byCfg = new Map<string, any[]>();
        for (const it of items) {
            const k = String(it.step11_product_id);
            byCfg.set(k, [...(byCfg.get(k) ?? []), it]);
        }
        const seenCfg = new Set<string>();
        const configurations = cfgs
            .map((p: any) => {
                p.required_unit_type = p.required_unit_type || fb.required_unit_type || "Sqft";
                p.base_required_qty = p.base_required_qty || fb.base_required_qty || 100;
                p.wastage_pct_default = p.wastage_pct_default || fb.wastage_pct_default || 0;
                p.description = p.description || fb.description;
                return { product: p, items: byCfg.get(String(p.id)) ?? [] };
            })
            .filter((c: any) => {
                const k = lc(c.product.config_name);
                if (seenCfg.has(k)) return false;
                seenCfg.add(k);
                return true;
            });
        return { configurations };
    }, null);
}

/** Row counts of the original data, for the admin screen. */
export async function originalCounts() {
    return safe(
        async () => {
            const [c, s, sh, m, p, tpl] = await Promise.all([
                readOriginal("material_categories"),
                readOriginal("material_subcategories"),
                readOriginal("shops"),
                readOriginal("materials"),
                readOriginal("products"),
                readOriginal("material_templates"),
            ]);
            return {
                categories: c.length + s.length,
                shops: sh.filter((x) => pick(x, "disabled") !== true).length,
                materials: m.filter((x) => pick(x, "disabled") !== true && isApproved(x)).length,
                products: p.length,
                templates: tpl.length,
                boq_templates: (await readSql(`SELECT COUNT(*)::int AS n FROM boq_templates`).catch(() => [{ n: 0 }]))[0]?.n ?? 0,
                bom_templates: (await readSql(`SELECT COUNT(*)::int AS n FROM bom_templates`).catch(() => [{ n: 0 }]))[0]?.n ?? 0,
                vendor_categories: (await readSql(`SELECT COUNT(*)::int AS n FROM vendor_categories`).catch(() => [{ n: 0 }]))[0]?.n ?? 0,
            };
        },
        { categories: 0, shops: 0, materials: 0, products: 0, templates: 0, boq_templates: 0, bom_templates: 0, vendor_categories: 0 },
    );
}

/**
 * "Save on use": when a company uses a SHARED category / subcategory / shop for something
 * it creates (its own material or product), a tiny row with that name is saved in the
 * company's OWN tables and linked. This way, removing the share later never leaves the
 * company's own items without a category or shop. Only the used name is saved, never the
 * whole shared list. Returns null when the name is not a shared one (old behavior).
 * `client` is the caller's open transaction, so the new row commits or rolls back with it.
 */
export async function materializeSharedCategory(
    client: any,
    orgId: number,
    name: string,
    parentId: number | null,
    createdBy: number,
): Promise<number | null> {
    try {
        if (!name || !(await assignedKinds(orgId)).has("categories")) return null;
        let inOriginal = false;
        if (parentId === null) {
            inOriginal = (await readSql(`SELECT 1 FROM material_categories WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`, [name])).length > 0;
        } else {
            const parent = (await client.query(`SELECT name FROM org_categories WHERE id = $1 AND organization_id = $2`, [parentId, orgId])).rows[0];
            if (!parent) return null;
            inOriginal =
                (
                    await readSql(
                        `SELECT 1 FROM material_subcategories
              WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND LOWER(TRIM(category)) = LOWER(TRIM($2)) LIMIT 1`,
                        [name, parent.name],
                    )
                ).length > 0;
        }
        if (!inOriginal) return null;
        const ins = await client.query(
            `INSERT INTO org_categories (organization_id, name, parent_id, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
            [orgId, name, parentId, createdBy],
        );
        return ins.rows[0]?.id ?? null;
    } catch (err: any) {
        console.error("[org-shared] could not save shared category on use:", err?.message ?? err);
        return null;
    }
}

export async function materializeSharedShop(client: any, orgId: number, shopRef: unknown, createdBy: number): Promise<number | null> {
    try {
        const id = typeof shopRef === "string" ? shopRef.trim() : "";
        if (!UUID.test(id) || !(await assignedKinds(orgId)).has("shops")) return null;
        const row = (await readOriginal("shops")).find((r) => str(pick(r, "id")) === id);
        const name = row ? str(pick(row, "name")).slice(0, 160) : "";
        if (!row || !name) return null;
        const have = (await client.query(`SELECT id FROM org_shops WHERE organization_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`, [orgId, name])).rows[0];
        if (have) return have.id;
        const ins = await client.query(
            `INSERT INTO org_shops (organization_id, name, contact_person, phone, email, gst_no, address, city, created_by)
       VALUES ($1, $2, '', $3, '', $4, $5, $6, $7) RETURNING id`,
            [orgId, name, str(pick(row, "contactNumber")).slice(0, 40), str(pick(row, "gstNo")).slice(0, 30), str(pick(row, "location")).slice(0, 400), str(pick(row, "city")).slice(0, 100), createdBy],
        );
        return ins.rows[0]?.id ?? null;
    } catch (err: any) {
        console.error("[org-shared] could not save shared shop on use:", err?.message ?? err);
        return null;
    }
}

/**
 * Material templates: the original master list (name, code, category ...).
 * A company never has templates of its own, so this simply shows the shared originals.
 * Read-only. `lite` leaves out the picture, like the original server does.
 */
export async function mergeTemplates(orgId: number, own: any[], lite: boolean): Promise<any[]> {
    if (!(await assignedKinds(orgId)).has("templates")) return own;
    return safe(async () => {
        const rows = await readSql(
            lite
                ? `SELECT (to_jsonb(t) - 'image') AS r FROM material_templates t ORDER BY t.created_at DESC NULLS LAST`
                : `SELECT to_jsonb(t) AS r FROM material_templates t ORDER BY t.created_at DESC NULLS LAST`,
        );
        const seen = new Set(own.map((t) => `${lc(t.name)}|${lc(t.code)}`));
        const shared = rows.map((x: any) => ({ ...x.r, shared: true })).filter((t: any) => !seen.has(`${lc(t.name)}|${lc(t.code)}`));
        return [...own, ...shared];
    }, own);
}

/** Name / code / category of a shared template, used to fill in a material the company creates from it. */
export async function sharedTemplateDefaults(
    orgId: number,
    templateId: unknown,
): Promise<{ name: string; code: string; category: string; subcategory: string } | null> {
    try {
        const id = typeof templateId === "string" ? templateId.trim() : "";
        if (!UUID.test(id) || !(await assignedKinds(orgId)).has("templates")) return null;
        const row = (await readSql(`SELECT (to_jsonb(t) - 'image') AS r FROM material_templates t WHERE t.id = $1`, [id]))[0]?.r;
        if (!row) return null;
        return {
            name: str(pick(row, "name")),
            code: str(pick(row, "code")),
            category: str(pick(row, "category")),
            subcategory: str(pick(row, "subcategory")),
        };
    } catch {
        return null;
    }
}

/**
 * Which templates count as "linked" (in use) for this company. The dashboard reads `usedIds`
 * to decide what to show under "Not Linked".
 *  - a template (own or shared) is linked when the company has a material with the same
 *    name + code (that is exactly what a material created from a template gets);
 *  - when Materials are also shared, a shared template used by an original material is linked too.
 */
export async function templateUsedIds(orgId: number): Promise<string[]> {
    try {
        const used = new Set<string>();
        const mats = await pool.query(`SELECT LOWER(TRIM(name)) AS n, LOWER(TRIM(COALESCE(code,''))) AS c FROM org_materials WHERE organization_id = $1`, [orgId]);
        const have = new Set(mats.rows.map((r: any) => `${r.n}|${r.c}`));

        if (await ensureOwnTemplatesTable()) {
            const own = await pool.query(
                `SELECT id::text AS id, LOWER(TRIM(name)) AS n, LOWER(TRIM(COALESCE(code,''))) AS c FROM org_material_templates WHERE organization_id = $1`,
                [orgId],
            );
            for (const t of own.rows) if (have.has(`${t.n}|${t.c}`)) used.add(t.id);
        }

        const kinds = await assignedKinds(orgId);
        if (kinds.has("templates")) {
            for (const t of await readSql(`SELECT id::text AS id, LOWER(TRIM(name)) AS n, LOWER(TRIM(COALESCE(code,''))) AS c FROM material_templates`)) {
                if (have.has(`${t.n}|${t.c}`)) used.add(t.id);
            }
            if (kinds.has("materials")) {
                for (const row of await readOriginal("materials")) {
                    const tid = str(pick(row, "template_id"));
                    if (tid && pick(row, "disabled") !== true && isApproved(row)) used.add(tid);
                }
            }
        }
        return [...used];
    } catch (err: any) {
        console.error("[org-shared] template usage failed:", err?.message ?? err);
        return [];
    }
}

/**
 * Saved BOQ templates (Finalize BOQ) and saved BOM templates (Generate BOM), shared read-only.
 *   GET /boq-templates , GET /bom-templates  ->  { templates: [...] }   (same shape as the original)
 * Answers only when the super-admin assigned that kind to the company; otherwise returns null
 * and the request behaves exactly as it did before.
 */
export async function sharedSavedTemplates(orgId: number, path: string): Promise<object | null> {
    const table = path === "/boq-templates" ? "boq_templates" : path === "/bom-templates" ? "bom_templates" : null;
    if (!table || !(await assignedKinds(orgId)).has(table)) return null;
    return safe(async () => {
        let hidden = new Set<string>();
        try {
            const { archiveService } = await import("./archive_service");
            const [a, t] = await Promise.all([archiveService.getArchivedItemIds(table), archiveService.getTrashedItemIds(table)]);
            hidden = new Set([...a, ...t].map(String));
        } catch {
            /* no archive info: show everything */
        }
        const rows = await readSql(`SELECT * FROM ${table} ORDER BY name ASC`);
        return { templates: rows.filter((r: any) => !hidden.has(String(r.id))).map((r: any) => ({ ...r, shared: true })) };
    }, null);
}