/**
 * Stage 5A: Company-isolated Catalog & Vendors routes (Categories/Subcategories,
 * Shops, Materials, Products). Loaded only by org_routes.ts when SUBSCRIPTIONS_ENABLED=true.
 *
 * Uses only org_categories, org_shops, org_materials, org_products.
 * Never reads or writes any existing BOQ table.
 */
import type { Express, Request, RequestHandler, Response } from "express";
import { pool, query } from "./db/client";
import {
  PLANS,
  PLAN_ORDER,
  getPlanLimit,
  isPlanId,
  planHasFeature,
  type LiveFeatureKey,
  type PlanId,
  type PlanLimits,
} from "../shared/plans";

export type OrgContext = {
  userId: number;
  organizationId: number;
  role: string;
  email: string;
  name: string;
};

type RouteHelpers = {
  requireOrg: RequestHandler;
  handle: (fn: (req: Request, res: Response) => Promise<void>) => RequestHandler;
  sendApiError: (
    res: Response,
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
};

const text = (value: unknown, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const positiveInt = (value: unknown): number | null => {
  if (value === "" || value == null) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const nonNegativeNum = (value: unknown, fallback = 0): number | null => {
  if (value === "" || value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n < 1e12 ? n : null;
};

function lowestPlanWithFeature(feature: LiveFeatureKey): PlanId {
  for (const id of PLAN_ORDER) {
    if (planHasFeature(id, feature)) return id;
  }
  return "enterprise";
}

export async function hasOrgCatalogTables(): Promise<boolean> {
  const res = await query(
    `SELECT to_regclass('public.org_categories') IS NOT NULL
        AND to_regclass('public.org_shops') IS NOT NULL
        AND to_regclass('public.org_materials') IS NOT NULL
        AND to_regclass('public.org_products') IS NOT NULL AS ok`,
  );
  return res.rows[0]?.ok === true;
}

export async function getOrgCatalogCounts(organizationId: number) {
  if (!(await hasOrgCatalogTables())) {
    return { categories: 0, shops: 0, materials: 0, products: 0, catalogReady: false };
  }
  const r = await query(
    `SELECT
       (SELECT COUNT(*)::int FROM org_categories WHERE organization_id = $1) AS categories,
       (SELECT COUNT(*)::int FROM org_shops WHERE organization_id = $1) AS shops,
       (SELECT COUNT(*)::int FROM org_materials WHERE organization_id = $1) AS materials,
       (SELECT COUNT(*)::int FROM org_products WHERE organization_id = $1) AS products`,
    [organizationId],
  );
  const row = r.rows[0] ?? {};
  return {
    categories: Number(row.categories ?? 0),
    shops: Number(row.shops ?? 0),
    materials: Number(row.materials ?? 0),
    products: Number(row.products ?? 0),
    catalogReady: true,
  };
}

export function registerOrgCatalogRoutes(
  app: Express,
  { requireOrg, handle, sendApiError }: RouteHelpers,
): void {
  const ensureTables = async (res: Response): Promise<boolean> => {
    if (await hasOrgCatalogTables()) return true;
    sendApiError(
      res,
      503,
      "CATALOG_MIGRATION_REQUIRED",
      "Catalog tables are not created yet. Run migrations/subscriptions/002_org_catalog.sql first.",
    );
    return false;
  };

  async function lockOrgPlan(client: any, organizationId: number): Promise<PlanId> {
    const orgRes = await client.query(`SELECT plan_id FROM org_organizations WHERE id = $1 FOR UPDATE`, [organizationId]);
    const raw = orgRes.rows[0]?.plan_id;
    return isPlanId(raw) ? raw : "free";
  }

  function rejectFeature(res: Response, planId: PlanId, feature: LiveFeatureKey, label: string) {
    const requiredPlan = lowestPlanWithFeature(feature);
    sendApiError(
      res,
      403,
      "FEATURE_NOT_AVAILABLE",
      `${label} is not included on your ${PLANS[planId].name} plan. Upgrade to ${PLANS[requiredPlan].name} or higher.`,
      { feature, planId, requiredPlan },
    );
  }

  function rejectLimit(
    res: Response,
    planId: PlanId,
    resource: keyof PlanLimits,
    used: number,
    limit: number,
    label: string,
  ) {
    sendApiError(
      res,
      403,
      "PLAN_LIMIT_REACHED",
      `${label} limit reached (${used}/${limit}) on the ${PLANS[planId].name} plan. Request an upgrade to add more.`,
      { resource, used, limit, planId },
    );
  }

  async function assertCategoryOwnership(
    client: any,
    organizationId: number,
    categoryId: number | null,
    subcategoryId: number | null,
  ): Promise<string | null> {
    if (categoryId !== null) {
      const r = await client.query(
        `SELECT id, parent_id FROM org_categories WHERE id = $1 AND organization_id = $2`,
        [categoryId, organizationId],
      );
      if (!r.rows[0]) return "Selected category does not exist in your organization.";
      if (r.rows[0].parent_id !== null) return "Selected category must be a top-level category.";
    }
    if (subcategoryId !== null) {
      const r = await client.query(
        `SELECT id, parent_id FROM org_categories WHERE id = $1 AND organization_id = $2`,
        [subcategoryId, organizationId],
      );
      if (!r.rows[0]) return "Selected subcategory does not exist in your organization.";
      if (r.rows[0].parent_id === null) return "Selected subcategory must belong to a parent category.";
      if (categoryId !== null && r.rows[0].parent_id !== categoryId) {
        return "Subcategory does not belong to the selected parent category.";
      }
    }
    return null;
  }

  // ==================== CATEGORIES & SUBCATEGORIES ====================
  app.get("/api/org/categories", requireOrg, handle(async (_req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const found = await query(
      `SELECT c.id, c.name, c.parent_id AS "parentId", p.name AS "parentName",
              c.description, c.created_at AS "createdAt"
         FROM org_categories c
         LEFT JOIN org_categories p ON p.id = c.parent_id AND p.organization_id = c.organization_id
        WHERE c.organization_id = $1
        ORDER BY COALESCE(c.parent_id, c.id), c.parent_id NULLS FIRST, c.name ASC`,
      [organizationId],
    );
    res.json({ categories: found.rows });
  }));

  app.post("/api/org/categories", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { userId, organizationId } = res.locals.org as OrgContext;
    const name = text(req.body?.name, 120);
    const parentId = req.body?.parentId == null || req.body?.parentId === "" ? null : positiveInt(req.body?.parentId);
    if (!name) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Category name is required.");
      return;
    }
    if (req.body?.parentId != null && req.body?.parentId !== "" && parentId === null) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid parent category.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "createCategories")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "createCategories", "Categories & Subcategories");
        return;
      }

      if (parentId !== null) {
        const parentRes = await client.query(
          `SELECT id, parent_id FROM org_categories WHERE id = $1 AND organization_id = $2`,
          [parentId, organizationId],
        );
        if (!parentRes.rows[0]) {
          await client.query("ROLLBACK");
          sendApiError(res, 400, "VALIDATION_ERROR", "Parent category not found in your organization.");
          return;
        }
        if (parentRes.rows[0].parent_id !== null) {
          await client.query("ROLLBACK");
          sendApiError(res, 400, "VALIDATION_ERROR", "Subcategories cannot be nested more than one level deep.");
          return;
        }
      }

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM org_categories WHERE organization_id = $1`,
        [organizationId],
      );
      const used = Number(countRes.rows[0]?.cnt ?? 0);
      const limit = getPlanLimit(planId, "categories");
      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        rejectLimit(res, planId, "categories", used, limit, "Categories");
        return;
      }

      const created = await client.query(
        `INSERT INTO org_categories (organization_id, name, parent_id, description, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, parent_id AS "parentId", description, created_at AS "createdAt"`,
        [organizationId, name, parentId, text(req.body?.description, 300), userId],
      );
      await client.query("COMMIT");
      res.status(201).json({ category: created.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.delete("/api/org/categories/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    if (!id) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid category ID.");
      return;
    }
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const planId: PlanId = isPlanId(orgRes.rows[0]?.plan_id) ? orgRes.rows[0].plan_id : "free";
    if (!planHasFeature(planId, "manageCategories")) {
      rejectFeature(res, planId, "manageCategories", "Manage Categories");
      return;
    }
    const del = await query(`DELETE FROM org_categories WHERE id = $1 AND organization_id = $2 RETURNING id`, [
      id,
      organizationId,
    ]);
    if (!del.rows[0]) {
      sendApiError(res, 404, "NOT_FOUND", "Category not found.");
      return;
    }
    res.json({ ok: true });
  }));

  // ==================== SHOPS ====================
  const SHOP_COLS = `id, name, contact_person AS "contactPerson", phone, email, gst_no AS "gstNo",
    address, city, created_at AS "createdAt"`;

  app.get("/api/org/shops", requireOrg, handle(async (_req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const found = await query(`SELECT ${SHOP_COLS} FROM org_shops WHERE organization_id = $1 ORDER BY id DESC`, [
      organizationId,
    ]);
    res.json({ shops: found.rows });
  }));

  app.post("/api/org/shops", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { userId, organizationId } = res.locals.org as OrgContext;
    const name = text(req.body?.name, 160);
    if (!name) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Shop name is required.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "manageShops")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "manageShops", "Shops Management");
        return;
      }
      const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM org_shops WHERE organization_id = $1`, [
        organizationId,
      ]);
      const used = Number(countRes.rows[0]?.cnt ?? 0);
      const limit = getPlanLimit(planId, "shops");
      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        rejectLimit(res, planId, "shops", used, limit, "Shops");
        return;
      }

      const created = await client.query(
        `INSERT INTO org_shops (organization_id, name, contact_person, phone, email, gst_no, address, city, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${SHOP_COLS}`,
        [
          organizationId,
          name,
          text(req.body?.contactPerson, 120),
          text(req.body?.phone, 40),
          text(req.body?.email, 160),
          text(req.body?.gstNo, 30),
          text(req.body?.address, 400),
          text(req.body?.city, 100),
          userId,
        ],
      );
      await client.query("COMMIT");
      res.status(201).json({ shop: created.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.put("/api/org/shops/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    const name = text(req.body?.name, 160);
    if (!id || !name) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Valid shop ID and name are required.");
      return;
    }
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const planId: PlanId = isPlanId(orgRes.rows[0]?.plan_id) ? orgRes.rows[0].plan_id : "free";
    if (!planHasFeature(planId, "manageShops")) {
      rejectFeature(res, planId, "manageShops", "Shops Management");
      return;
    }
    const updated = await query(
      `UPDATE org_shops
          SET name = $3, contact_person = $4, phone = $5, email = $6, gst_no = $7, address = $8, city = $9
        WHERE id = $1 AND organization_id = $2
        RETURNING ${SHOP_COLS}`,
      [
        id,
        organizationId,
        name,
        text(req.body?.contactPerson, 120),
        text(req.body?.phone, 40),
        text(req.body?.email, 160),
        text(req.body?.gstNo, 30),
        text(req.body?.address, 400),
        text(req.body?.city, 100),
      ],
    );
    if (!updated.rows[0]) {
      sendApiError(res, 404, "NOT_FOUND", "Shop not found.");
      return;
    }
    res.json({ shop: updated.rows[0] });
  }));

  app.delete("/api/org/shops/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    if (!id) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid shop ID.");
      return;
    }
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const planId: PlanId = isPlanId(orgRes.rows[0]?.plan_id) ? orgRes.rows[0].plan_id : "free";
    if (!planHasFeature(planId, "manageShops")) {
      rejectFeature(res, planId, "manageShops", "Shops Management");
      return;
    }
    const del = await query(`DELETE FROM org_shops WHERE id = $1 AND organization_id = $2 RETURNING id`, [
      id,
      organizationId,
    ]);
    if (!del.rows[0]) {
      sendApiError(res, 404, "NOT_FOUND", "Shop not found.");
      return;
    }
    res.json({ ok: true });
  }));

  // ==================== MATERIALS ====================
  app.get("/api/org/materials", requireOrg, handle(async (_req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const found = await query(
      `SELECT m.id, m.name, m.code,
              m.category_id AS "categoryId", c.name AS "categoryName",
              m.subcategory_id AS "subcategoryId", sc.name AS "subcategoryName",
              m.shop_id AS "shopId", s.name AS "shopName",
              m.unit, m.rate::float AS rate, m.gst_percent::float AS "gstPercent",
              m.brand, m.specification, m.created_at AS "createdAt"
         FROM org_materials m
         LEFT JOIN org_categories c ON c.id = m.category_id AND c.organization_id = m.organization_id
         LEFT JOIN org_categories sc ON sc.id = m.subcategory_id AND sc.organization_id = m.organization_id
         LEFT JOIN org_shops s ON s.id = m.shop_id AND s.organization_id = m.organization_id
        WHERE m.organization_id = $1
        ORDER BY m.id DESC`,
      [organizationId],
    );
    res.json({ materials: found.rows });
  }));

  app.post("/api/org/materials", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { userId, organizationId } = res.locals.org as OrgContext;
    const name = text(req.body?.name, 160);
    const rate = nonNegativeNum(req.body?.rate, 0);
    const gstPercent = nonNegativeNum(req.body?.gstPercent, 18);
    const categoryId = positiveInt(req.body?.categoryId);
    const subcategoryId = positiveInt(req.body?.subcategoryId);
    const shopId = positiveInt(req.body?.shopId);

    if (!name || rate === null || gstPercent === null || gstPercent > 100) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Enter material name, valid rate, and GST % (0-100).");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "createOwnMaterials")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "createOwnMaterials", "Own Materials Creation");
        return;
      }

      const catErr = await assertCategoryOwnership(client, organizationId, categoryId, subcategoryId);
      if (catErr) {
        await client.query("ROLLBACK");
        sendApiError(res, 400, "VALIDATION_ERROR", catErr);
        return;
      }
      if (shopId !== null) {
        const sRes = await client.query(`SELECT id FROM org_shops WHERE id = $1 AND organization_id = $2`, [
          shopId,
          organizationId,
        ]);
        if (!sRes.rows[0]) {
          await client.query("ROLLBACK");
          sendApiError(res, 400, "VALIDATION_ERROR", "Selected shop does not exist in your organization.");
          return;
        }
      }

      const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM org_materials WHERE organization_id = $1`, [
        organizationId,
      ]);
      const used = Number(countRes.rows[0]?.cnt ?? 0);
      const limit = getPlanLimit(planId, "ownMaterials");
      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        rejectLimit(res, planId, "ownMaterials", used, limit, "Own Materials");
        return;
      }

      const created = await client.query(
        `INSERT INTO org_materials
           (organization_id, name, code, category_id, subcategory_id, shop_id, unit, rate, gst_percent, brand, specification, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, name, code, category_id AS "categoryId", subcategory_id AS "subcategoryId",
                   shop_id AS "shopId", unit, rate::float AS rate, gst_percent::float AS "gstPercent",
                   brand, specification, created_at AS "createdAt"`,
        [
          organizationId,
          name,
          text(req.body?.code, 60),
          categoryId,
          subcategoryId,
          shopId,
          text(req.body?.unit || "pcs", 30) || "pcs",
          rate,
          gstPercent,
          text(req.body?.brand, 100),
          text(req.body?.specification, 400),
          userId,
        ],
      );
      await client.query("COMMIT");
      res.status(201).json({ material: created.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.put("/api/org/materials/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    const name = text(req.body?.name, 160);
    const rate = nonNegativeNum(req.body?.rate, 0);
    const gstPercent = nonNegativeNum(req.body?.gstPercent, 18);
    const categoryId = positiveInt(req.body?.categoryId);
    const subcategoryId = positiveInt(req.body?.subcategoryId);
    const shopId = positiveInt(req.body?.shopId);

    if (!id || !name || rate === null || gstPercent === null || gstPercent > 100) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Enter valid material ID, name, rate, and GST %.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "manageMaterials")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "manageMaterials", "Manage Materials");
        return;
      }
      const catErr = await assertCategoryOwnership(client, organizationId, categoryId, subcategoryId);
      if (catErr) {
        await client.query("ROLLBACK");
        sendApiError(res, 400, "VALIDATION_ERROR", catErr);
        return;
      }
      if (shopId !== null) {
        const sRes = await client.query(`SELECT id FROM org_shops WHERE id = $1 AND organization_id = $2`, [
          shopId,
          organizationId,
        ]);
        if (!sRes.rows[0]) {
          await client.query("ROLLBACK");
          sendApiError(res, 400, "VALIDATION_ERROR", "Selected shop does not exist in your organization.");
          return;
        }
      }
      const updated = await client.query(
        `UPDATE org_materials
            SET name = $3, code = $4, category_id = $5, subcategory_id = $6, shop_id = $7,
                unit = $8, rate = $9, gst_percent = $10, brand = $11, specification = $12
          WHERE id = $1 AND organization_id = $2
          RETURNING id, name, code, category_id AS "categoryId", subcategory_id AS "subcategoryId",
                    shop_id AS "shopId", unit, rate::float AS rate, gst_percent::float AS "gstPercent",
                    brand, specification, created_at AS "createdAt"`,
        [
          id,
          organizationId,
          name,
          text(req.body?.code, 60),
          categoryId,
          subcategoryId,
          shopId,
          text(req.body?.unit || "pcs", 30) || "pcs",
          rate,
          gstPercent,
          text(req.body?.brand, 100),
          text(req.body?.specification, 400),
        ],
      );
      if (!updated.rows[0]) {
        await client.query("ROLLBACK");
        sendApiError(res, 404, "NOT_FOUND", "Material not found.");
        return;
      }
      await client.query("COMMIT");
      res.json({ material: updated.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.delete("/api/org/materials/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    if (!id) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid material ID.");
      return;
    }
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const planId: PlanId = isPlanId(orgRes.rows[0]?.plan_id) ? orgRes.rows[0].plan_id : "free";
    if (!planHasFeature(planId, "manageMaterials")) {
      rejectFeature(res, planId, "manageMaterials", "Manage Materials");
      return;
    }
    const del = await query(`DELETE FROM org_materials WHERE id = $1 AND organization_id = $2 RETURNING id`, [
      id,
      organizationId,
    ]);
    if (!del.rows[0]) {
      sendApiError(res, 404, "NOT_FOUND", "Material not found.");
      return;
    }
    res.json({ ok: true });
  }));

  // ==================== PRODUCTS ====================
  function cleanProductItems(raw: unknown) {
    if (!Array.isArray(raw)) return [];
    const out: { materialId: number | null; materialName: string; qty: number; unit: string; rate: number }[] = [];
    for (const item of raw.slice(0, 100)) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const materialName = text(obj.materialName, 160);
      const qty = nonNegativeNum(obj.qty, 0);
      const rate = nonNegativeNum(obj.rate, 0);
      if (!materialName || qty === null || rate === null) continue;
      out.push({
        materialId: positiveInt(obj.materialId),
        materialName,
        qty,
        unit: text(obj.unit || "pcs", 30) || "pcs",
        rate,
      });
    }
    return out;
  }

  app.get("/api/org/products", requireOrg, handle(async (_req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const found = await query(
      `SELECT p.id, p.name, p.code,
              p.category_id AS "categoryId", c.name AS "categoryName",
              p.subcategory_id AS "subcategoryId", sc.name AS "subcategoryName",
              p.unit, p.base_rate::float AS "baseRate", p.description,
              p.items_json AS items, p.created_at AS "createdAt"
         FROM org_products p
         LEFT JOIN org_categories c ON c.id = p.category_id AND c.organization_id = p.organization_id
         LEFT JOIN org_categories sc ON sc.id = p.subcategory_id AND sc.organization_id = p.organization_id
        WHERE p.organization_id = $1
        ORDER BY p.id DESC`,
      [organizationId],
    );
    res.json({ products: found.rows });
  }));

  app.post("/api/org/products", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { userId, organizationId } = res.locals.org as OrgContext;
    const name = text(req.body?.name, 160);
    const baseRate = nonNegativeNum(req.body?.baseRate, 0);
    const categoryId = positiveInt(req.body?.categoryId);
    const subcategoryId = positiveInt(req.body?.subcategoryId);
    const items = cleanProductItems(req.body?.items);

    if (!name || baseRate === null) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Product name and valid base rate are required.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "createProduct")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "createProduct", "Create Products");
        return;
      }

      const catErr = await assertCategoryOwnership(client, organizationId, categoryId, subcategoryId);
      if (catErr) {
        await client.query("ROLLBACK");
        sendApiError(res, 400, "VALIDATION_ERROR", catErr);
        return;
      }

      const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM org_products WHERE organization_id = $1`, [
        organizationId,
      ]);
      const used = Number(countRes.rows[0]?.cnt ?? 0);
      const limit = getPlanLimit(planId, "products");
      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        rejectLimit(res, planId, "products", used, limit, "Products");
        return;
      }

      const created = await client.query(
        `INSERT INTO org_products
           (organization_id, name, code, category_id, subcategory_id, unit, base_rate, description, items_json, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
         RETURNING id, name, code, category_id AS "categoryId", subcategory_id AS "subcategoryId",
                   unit, base_rate::float AS "baseRate", description, items_json AS items, created_at AS "createdAt"`,
        [
          organizationId,
          name,
          text(req.body?.code, 60),
          categoryId,
          subcategoryId,
          text(req.body?.unit || "sqft", 30) || "sqft",
          baseRate,
          text(req.body?.description, 500),
          JSON.stringify(items),
          userId,
        ],
      );
      await client.query("COMMIT");
      res.status(201).json({ product: created.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.put("/api/org/products/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    const name = text(req.body?.name, 160);
    const baseRate = nonNegativeNum(req.body?.baseRate, 0);
    const categoryId = positiveInt(req.body?.categoryId);
    const subcategoryId = positiveInt(req.body?.subcategoryId);
    const items = cleanProductItems(req.body?.items);

    if (!id || !name || baseRate === null) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Valid product ID, name, and base rate are required.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const planId = await lockOrgPlan(client, organizationId);
      if (!planHasFeature(planId, "basicProductEdit") && !planHasFeature(planId, "createProduct")) {
        await client.query("ROLLBACK");
        rejectFeature(res, planId, "basicProductEdit", "Edit Products");
        return;
      }
      const catErr = await assertCategoryOwnership(client, organizationId, categoryId, subcategoryId);
      if (catErr) {
        await client.query("ROLLBACK");
        sendApiError(res, 400, "VALIDATION_ERROR", catErr);
        return;
      }
      const updated = await client.query(
        `UPDATE org_products
            SET name = $3, code = $4, category_id = $5, subcategory_id = $6,
                unit = $7, base_rate = $8, description = $9, items_json = $10::jsonb
          WHERE id = $1 AND organization_id = $2
          RETURNING id, name, code, category_id AS "categoryId", subcategory_id AS "subcategoryId",
                    unit, base_rate::float AS "baseRate", description, items_json AS items, created_at AS "createdAt"`,
        [
          id,
          organizationId,
          name,
          text(req.body?.code, 60),
          categoryId,
          subcategoryId,
          text(req.body?.unit || "sqft", 30) || "sqft",
          baseRate,
          text(req.body?.description, 500),
          JSON.stringify(items),
        ],
      );
      if (!updated.rows[0]) {
        await client.query("ROLLBACK");
        sendApiError(res, 404, "NOT_FOUND", "Product not found.");
        return;
      }
      await client.query("COMMIT");
      res.json({ product: updated.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  app.delete("/api/org/products/:id", requireOrg, handle(async (req, res) => {
    if (!(await ensureTables(res))) return;
    const { organizationId } = res.locals.org as OrgContext;
    const id = positiveInt(req.params.id);
    if (!id) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid product ID.");
      return;
    }
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const planId: PlanId = isPlanId(orgRes.rows[0]?.plan_id) ? orgRes.rows[0].plan_id : "free";
    if (!planHasFeature(planId, "createProduct")) {
      rejectFeature(res, planId, "createProduct", "Delete Products");
      return;
    }
    const del = await query(`DELETE FROM org_products WHERE id = $1 AND organization_id = $2 RETURNING id`, [
      id,
      organizationId,
    ]);
    if (!del.rows[0]) {
      sendApiError(res, 404, "NOT_FOUND", "Product not found.");
      return;
    }
    res.json({ ok: true });
  }));
}
