/**
 * Isolated API bridge for registered company users (`orgToken` signed with ORG_JWT_SECRET).
 * Mounted BEFORE existing BOQ routes ONLY when SUBSCRIPTIONS_ENABLED=true.
 *
 * - Existing BOQ users (JWT_SECRET), public routes, Sign Up, and Time88 never carry
 *   an ORG_JWT_SECRET token, so this middleware immediately calls next() for them.
 * - Any request carrying a valid orgToken is handled strictly against org_* tables
 *   and NEVER falls through to existing BOQ routes or tables.
 */
import type { Express, NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { extractTokenFromHeader } from "./auth";
import { pool, query } from "./db/client";
import { hasOrgCatalogTables, type OrgContext } from "./org_catalog_routes";
import { mergeCategoryNames, mergeMaterials, mergeProducts, mergeShops, mergeSubcategoryNames, mergeSubcategoryRows, sharedProductRead, materializeSharedCategory, materializeSharedShop, mergeTemplates, sharedTemplateDefaults, templateUsedIds, sharedSavedTemplates } from "./org_shared";
import { addBatch, addItem, createVersion, deleteItem, deleteVersion, itemsByVersion, listVersions, reorderItems, setCategoryOrder, updateItem, updateVersion } from "./org_boq";
import { handleOrgBoqExtras } from "./org_boq_finalize";
import { handleOrgSavedTemplates } from "./org_saved_templates";
import { handleOrgPurchaseOrders } from "./org_po";
import { handleOrgVendorCategories } from "./org_vendor_categories";
import { removeCompanyProject } from "./org_project_cleanup";
import { createOwnTemplate, deleteOwnTemplate, listOwnTemplates, ownTemplateDefaults, updateOwnTemplate } from "./org_templates";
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

type OrgSession = { userId: number; organizationId: number };

const text = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const posInt = (v: unknown): number | null => {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const nonNegNum = (v: unknown, fallback = 0): number | null => {
  if (v === "" || v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e12 ? n : null;
};

function lowestPlan(feature: LiveFeatureKey): PlanId {
  for (const id of PLAN_ORDER) {
    if (planHasFeature(id, feature)) return id;
  }
  return "enterprise";
}

function sendErr(
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  res.status(status).json({ code, message, ...extra });
}

export async function registerOrgBridge(app: Express): Promise<void> {
  const secret = process.env.ORG_JWT_SECRET ?? "";
  if (secret.length < 32) return;

  const ready = await query(
    `SELECT to_regclass('public.org_organizations') IS NOT NULL
        AND to_regclass('public.org_users') IS NOT NULL
        AND to_regclass('public.org_projects') IS NOT NULL AS ok`,
  );
  if (!ready.rows[0]?.ok) return;

  async function resolveOrgFromRequest(req: Request): Promise<OrgContext | null> {
    const rawAuth =
      (req.headers.authorization as string | undefined) ||
      ((req.headers as any).Authorization as string | undefined) ||
      (typeof req.query.token === "string" ? req.query.token : undefined);
    const token = extractTokenFromHeader(rawAuth);
    if (!token) return null;

    try {
      const payload = jwt.verify(token, secret) as OrgSession;
      if (!payload?.userId || !payload?.organizationId) return null;
      const found = await query(
        `SELECT id, organization_id, role, email, name
           FROM org_users
          WHERE id = $1 AND organization_id = $2`,
        [payload.userId, payload.organizationId],
      );
      const u = found.rows[0];
      if (!u) return null;
      return {
        userId: u.id,
        organizationId: u.organization_id,
        role: u.role,
        email: u.email,
        name: u.name,
      };
    } catch {
      return null;
    }
  }

  async function getPlan(organizationId: number): Promise<PlanId> {
    const r = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const raw = r.rows[0]?.plan_id;
    return isPlanId(raw) ? raw : "free";
  }

  async function lockPlan(client: any, organizationId: number): Promise<PlanId> {
    const r = await client.query(`SELECT plan_id FROM org_organizations WHERE id = $1 FOR UPDATE`, [organizationId]);
    const raw = r.rows[0]?.plan_id;
    return isPlanId(raw) ? raw : "free";
  }

  function rejectFeature(res: Response, planId: PlanId, feature: LiveFeatureKey, label: string) {
    const requiredPlan = lowestPlan(feature);
    sendErr(
      res,
      403,
      "FEATURE_NOT_AVAILABLE",
      `${label} is not available on your ${PLANS[planId].name} plan. Upgrade to ${PLANS[requiredPlan].name} or higher.`,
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
    sendErr(
      res,
      403,
      "PLAN_LIMIT_REACHED",
      `${label} limit reached (${used}/${limit}) on the ${PLANS[planId].name} plan. Request an upgrade to add more.`,
      { resource, used, limit, planId },
    );
  }

  async function resolveCategoryIdByName(
    client: any,
    organizationId: number,
    name: string,
    parentId: number | null,
    createdBy?: number,
  ): Promise<number | null> {
    if (!name) return null;
    const found = await client.query(
      `SELECT id FROM org_categories
        WHERE organization_id = $1
          AND LOWER(name) = LOWER($2)
          AND (
            ($3::int IS NULL AND parent_id IS NULL)
            OR parent_id = $3::int
          )
        LIMIT 1`,
      [organizationId, name, parentId],
    );
    if (found.rows[0]?.id) return found.rows[0].id;
    // Not one of the company's own categories: if it is a SHARED one the company just used,
    // save a small own copy of that name so the link survives if the share is removed later.
    return createdBy ? await materializeSharedCategory(client, organizationId, name, parentId, createdBy) : null;
  }

  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    // Never intercept /api/org/* or /api/auth/*
    if (req.path.startsWith("/org/") || req.path === "/org" || req.path.startsWith("/auth/")) {
      next();
      return;
    }

    void (async () => {
      try {
        const org = await resolveOrgFromRequest(req);
        if (!org) {
          // Not an orgToken (existing BOQ user, public, or Time88) -> untouched pass-through
          next();
          return;
        }

        const { userId, organizationId } = org;
        res.setHeader("Cache-Control", "no-store, private");
        const p = req.path;
        const m = req.method.toUpperCase();

        // ---- Company BOQ / Finalize BOQ extras (make-final, sync-from-bom, save-edits, history, approvals ...) ----
        if (
          await handleOrgBoqExtras({
            orgId: organizationId,
            userId,
            userName: String(org.name || org.email || "User"),
            method: m,
            path: p,
            req,
            res,
          })
        ) {
          return;
        }

        // ---- Company saved BOQ / BOM templates (own + shared, no duplicates) ----
        if (await handleOrgSavedTemplates({ orgId: organizationId, method: m, path: p, req, res })) {
          return;
        }

        // ---- Company Purchase Orders (generate from the company's own BOM/BOQ) ----
        if (
          await handleOrgPurchaseOrders({
            orgId: organizationId,
            userName: String(org.name || org.email || "User"),
            method: m,
            path: p,
            req,
            res,
          })
        ) {
          return;
        }

        // ---- Company vendor categories (own + shared) ----
        if (await handleOrgVendorCategories({ orgId: organizationId, method: m, path: p, req, res })) {
          return;
        }

        // ---- Shared shell / chrome endpoints ----
        if (m === "GET" && p === "/my-permissions") {
          res.json({ projects: [], currentProjectId: null, isCustomManaged: false, modules: [] });
          return;
        }
        if (m === "POST" && p === "/set-active-project") {
          res.json({ ok: true });
          return;
        }
        if (m === "POST" && p === "/audit/navigate") {
          res.json({ ok: true });
          return;
        }
        if (m === "GET" && p === "/sidebar-subcategories") {
          const planId = await getPlan(organizationId);
          if (!planHasFeature(planId, "allEstimators")) {
            res.json({ subcategories: [] });
            return;
          }
          res.json({
            subcategories: [
              { id: "civil-wall", name: "Civil", href: "/estimators/civil-wall", icon: "BrickWall", category: "Estimators" },
              { id: "doors", name: "Doors", href: "/estimators/doors", icon: "DoorOpen", category: "Estimators" },
              { id: "false-ceiling", name: "False Ceiling", href: "/estimators/false-ceiling", icon: "Cloud", category: "Estimators" },
              { id: "flooring", name: "Flooring", href: "/estimators/flooring", icon: "Layers", category: "Estimators" },
              { id: "painting", name: "Painting", href: "/estimators/painting", icon: "PaintBucket", category: "Estimators" },
              { id: "blinds", name: "Blinds", href: "/estimators/blinds", icon: "Blinds", category: "Estimators" },
              { id: "electrical", name: "Electrical", href: "/estimators/electrical", icon: "Zap", category: "Estimators" },
              { id: "plumbing", name: "Plumbing", href: "/estimators/plumbing", icon: "Droplets", category: "Estimators" },
            ],
          });
          return;
        }
        if (m === "GET" && p === "/alerts") {
          res.json({ alerts: [] });
          return;
        }
        if (m === "GET" && p === "/support-messages") {
          res.json({ messages: [] });
          return;
        }
        if (m === "GET" && p === "/shops-pending-approval") {
          res.json({ shops: [] });
          return;
        }
        if (m === "GET" && p === "/material-submissions-pending-approval") {
          res.json({ submissions: [] });
          return;
        }
        if (m === "GET" && p === "/material-approval-requests") {
          res.json({ requests: [] });
          return;
        }
        if (m === "GET" && p === "/product-approvals") {
          res.json({ approvals: [] });
          return;
        }
        if (m === "GET" && p === "/bom-approvals") {
          res.json({ approvals: [] });
          return;
        }
        if (m === "GET" && p === "/vendor-categories") {
          res.json({ categories: [] });
          return;
        }
        if (m === "GET" && p === "/admin/duplicates/materials") {
          res.json({ duplicates: [] });
          return;
        }
        if (m === "GET" && (p === "/material-templates" || p === "/material-templates/usage")) {
          if (p === "/material-templates/usage") {
            res.json({ usage: {}, usedIds: await templateUsedIds(organizationId) });
            return;
          }
          const lite = String(req.query.lite ?? "") === "1";
          res.json({ templates: await mergeTemplates(organizationId, await listOwnTemplates(organizationId, lite), lite) });
          return;
        }

        // ---- The company's OWN material templates (saved under its own company id) ----
        if (m === "POST" && p === "/material-templates") {
          const planId = await getPlan(organizationId);
          if (!planHasFeature(planId, "createOwnMaterials")) {
            rejectFeature(res, planId, "createOwnMaterials", "Create Materials");
            return;
          }
          const made = await createOwnTemplate(organizationId, userId, req.body ?? {});
          if (!made.ok) {
            sendErr(res, 400, "VALIDATION_ERROR", made.message);
            return;
          }
          res.status(201).json({ template: made.template });
          return;
        }
        const ownTplMatch = p.match(/^\/material-templates\/(\d+)$/);
        if (ownTplMatch && (m === "PUT" || m === "PATCH" || m === "DELETE")) {
          const planId = await getPlan(organizationId);
          if (!planHasFeature(planId, "manageMaterials")) {
            rejectFeature(res, planId, "manageMaterials", "Manage Materials");
            return;
          }
          const tplId = Number(ownTplMatch[1]);
          if (m === "DELETE") {
            const gone = await deleteOwnTemplate(organizationId, tplId);
            if (!gone) {
              sendErr(res, 404, "NOT_FOUND", "Template not found.");
              return;
            }
            res.json({ ok: true });
            return;
          }
          const updated = await updateOwnTemplate(organizationId, tplId, req.body ?? {});
          if (!updated) {
            sendErr(res, 404, "NOT_FOUND", "Template not found.");
            return;
          }
          res.json({ template: updated });
          return;
        }
        // Shared (original) items use long UUID ids and are read-only for companies
        if (
          (m === "PUT" || m === "PATCH" || m === "DELETE") &&
          /^\/(?:materials|shops|products|step11-products|material-templates)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p)
        ) {
          sendErr(res, 403, "SHARED_READ_ONLY", "This item is shared with your company and cannot be edited or deleted.");
          return;
        }

        // ---- Delete a company project: also clears that project's own BOM / draft POs (no leftovers) ----
        {
          const delProj = m === "DELETE" ? p.match(/^\/boq-projects\/(\d+)$/) : null;
          if (delProj) {
            const r = await removeCompanyProject(organizationId, Number(delProj[1]));
            if (!r.projectRemoved) {
              sendErr(res, 404, "NOT_FOUND", "Project not found.");
              return;
            }
            res.json({ ok: true });
            return;
          }
        }

        // ---- Projects (org_projects) ----
        if (m === "GET" && p === "/boq-projects") {
          const r = await query(
            `SELECT id::text AS id, name, client, target_budget::text AS budget, location,
                    billing_address AS client_address, gst_no, project_value::text AS project_value,
                    'active' AS project_status, created_at
               FROM org_projects
              WHERE organization_id = $1
              ORDER BY id DESC`,
            [organizationId],
          );
          res.json({ projects: r.rows });
          return;
        }

        if (m === "POST" && p === "/boq-projects") {
          const body = req.body ?? {};
          const name = text(body.name);
          const budget = body.budget === "" || body.budget == null ? null : nonNegNum(body.budget, 0);
          const projectValue =
            body.project_value === "" || body.project_value == null ? null : nonNegNum(body.project_value, 0);
          if (!name) {
            sendErr(res, 400, "VALIDATION_ERROR", "Project name is required.");
            return;
          }
          if (
            (body.budget !== "" && body.budget != null && budget === null) ||
            (body.project_value !== "" && body.project_value != null && projectValue === null)
          ) {
            sendErr(res, 400, "VALIDATION_ERROR", "Budget and project value must be valid positive numbers.");
            return;
          }

          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            const limit = getPlanLimit(planId, "activeProjects");
            const cntRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM org_projects WHERE organization_id = $1`,
              [organizationId],
            );
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "activeProjects", used, limit, "Projects");
              return;
            }
            const ins = await client.query(
              `INSERT INTO org_projects
                 (organization_id, name, client, gst_no, location, billing_address, target_budget, project_value, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               RETURNING id::text AS id, name, client, target_budget::text AS budget, location,
                         billing_address AS client_address, gst_no, project_value::text AS project_value,
                         'active' AS project_status, created_at`,
              [
                organizationId,
                name,
                text(body.client),
                text(body.gst_no, 30),
                text(body.location),
                text(body.client_address, 500),
                budget,
                projectValue,
                userId,
              ],
            );
            await client.query("COMMIT");
            res.status(201).json(ins.rows[0]);
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        const projMatch = p.match(/^\/boq-projects\/(\d+)$/);
        if (projMatch) {
          const id = Number(projMatch[1]);
          if (m === "PUT") {
            const body = req.body ?? {};
            const name = text(body.name);
            if (!name) {
              sendErr(res, 400, "VALIDATION_ERROR", "Project name is required.");
              return;
            }
            const budget = body.budget === "" || body.budget == null ? null : nonNegNum(body.budget, 0);
            const projectValue =
              body.project_value === "" || body.project_value == null ? null : nonNegNum(body.project_value, 0);
            const upd = await query(
              `UPDATE org_projects
                  SET name = $3, client = $4, gst_no = $5, location = $6, billing_address = $7,
                      target_budget = $8, project_value = $9
                WHERE id = $1 AND organization_id = $2
                RETURNING id::text AS id, name, client, target_budget::text AS budget, location,
                          billing_address AS client_address, gst_no, project_value::text AS project_value,
                          'active' AS project_status, created_at`,
              [
                id,
                organizationId,
                name,
                text(body.client),
                text(body.gst_no, 30),
                text(body.location),
                text(body.client_address, 500),
                budget,
                projectValue,
              ],
            );
            if (!upd.rows[0]) {
              sendErr(res, 404, "NOT_FOUND", "Project not found.");
              return;
            }
            res.json({ project: upd.rows[0] });
            return;
          }
          if (m === "DELETE") {
            const del = await query(`DELETE FROM org_projects WHERE id = $1 AND organization_id = $2 RETURNING id`, [
              id,
              organizationId,
            ]);
            if (!del.rows[0]) {
              sendErr(res, 404, "NOT_FOUND", "Project not found.");
              return;
            }
            res.json({ ok: true });
            return;
          }
        }

        // ---- Company BOM (Generate BOM): versions + items saved under the company's own id ----
        {
          const fail = (r: { status: number; message: string; code?: string }) => res.status(r.status).json({ message: r.message, ...(r.code ? { code: r.code } : {}) });
          const verOnly = p.match(/^\/boq-versions\/([^/]+)$/);
          const verCat = p.match(/^\/boq-versions\/([^/]+)\/category-order$/);
          const itemOnly = p.match(/^\/boq-items\/([^/]+)$/);
          const itemsOfVer = p.match(/^\/boq-items\/version\/([^/]+)$/);

          if (m === "GET" && verOnly) {
            const rows = await listVersions(organizationId, decodeURIComponent(verOnly[1]), req.query.type ? String(req.query.type) : undefined, String(req.query.excludeApproved ?? "") === "true");
            res.json({ versions: rows });
            return;
          }
          if (m === "POST" && p === "/boq-versions") {
            const out = await createVersion(organizationId, req.body ?? {});
            if (!out.ok) return void fail(out);
            res.json(out.body);
            return;
          }
          if ((m === "PUT" || m === "PATCH") && verOnly) {
            const out = await updateVersion(organizationId, decodeURIComponent(verOnly[1]), req.body ?? {});
            if (!out.ok) return void fail(out);
            res.json({ message: "Version updated successfully" });
            return;
          }
          if (m === "DELETE" && verOnly) {
            const gone = await deleteVersion(organizationId, decodeURIComponent(verOnly[1]));
            if (!gone) return void fail({ status: 404, message: "Version not found" });
            res.json({ message: "Version deleted" });
            return;
          }
          if (m === "POST" && verCat) {
            const done = await setCategoryOrder(organizationId, decodeURIComponent(verCat[1]), req.body?.categoryOrder);
            if (!done) return void fail({ status: 404, message: "Version not found" });
            res.json({ message: "Category order saved successfully" });
            return;
          }
          if (m === "GET" && itemsOfVer) {
            res.json({ items: await itemsByVersion(organizationId, decodeURIComponent(itemsOfVer[1])) });
            return;
          }
          if (m === "POST" && p === "/boq-items") {
            const out = await addItem(organizationId, req.body ?? {});
            if (!out.ok) return void fail(out);
            res.json(out.body);
            return;
          }
          if (m === "POST" && p === "/boq-items/batch") {
            const out = await addBatch(organizationId, req.body ?? {});
            if (!out.ok) return void fail(out);
            res.status(201).json(out.body);
            return;
          }
          if (m === "POST" && p === "/boq-items/reorder") {
            if (!(await reorderItems(organizationId, req.body?.itemIds))) return void fail({ status: 400, message: "itemIds array is required" });
            res.json({ message: "Sort order updated successfully" });
            return;
          }
          if ((m === "PUT" || m === "PATCH") && itemOnly) {
            const out = await updateItem(organizationId, decodeURIComponent(itemOnly[1]), req.body ?? {});
            if (!out.ok) return void fail(out);
            res.json(out.body);
            return;
          }
          if (m === "DELETE" && itemOnly) {
            const out = await deleteItem(organizationId, decodeURIComponent(itemOnly[1]));
            if (!out.ok) return void fail(out);
            res.json(out.body);
            return;
          }
        }

        if (m === "GET" && p.startsWith("/boq-versions/")) {
          res.json({ versions: [] });
          return;
        }
        if (m === "GET" && p.startsWith("/boq-items/version/")) {
          res.json({ items: [] });
          return;
        }

        // ---- Check Stage 5A catalog tables exist before serving catalog endpoints ----
        const catalogReady = await hasOrgCatalogTables();
        const requireCatalogTables = () => {
          if (catalogReady) return true;
          sendErr(
            res,
            503,
            "CATALOG_MIGRATION_REQUIRED",
            "Run migrations/subscriptions/002_org_catalog.sql to enable Categories, Shops, Materials & Products.",
          );
          return false;
        };

        // ---- Shared products: product details (materials/rates) from the original catalog ----
        // Only answers GET requests for UUID ids that belong to the original catalog AND only when
        // the super-admin assigned Products to this company. Everything else continues as before.
        if (m === "GET") {
          const sharedDetail = (await sharedProductRead(organizationId, p)) ?? (await sharedSavedTemplates(organizationId, p));
          if (sharedDetail) {
            res.json(sharedDetail);
            return;
          }
        }

        // ---- Categories & Subcategories (org_categories) ----
        if (m === "GET" && (p === "/categories" || p === "/material-categories")) {
          if (!catalogReady) {
            res.json({ categories: [] });
            return;
          }
          const r = await query(
            `SELECT name FROM org_categories WHERE organization_id = $1 AND parent_id IS NULL ORDER BY name ASC`,
            [organizationId],
          );
          res.json({ categories: await mergeCategoryNames(organizationId, r.rows.map((row) => row.name)) });
          return;
        }

        if (m === "POST" && (p === "/categories" || p === "/material-categories")) {
          if (!requireCatalogTables()) return;
          const name = text(req.body?.name ?? req.body?.category, 120);
          if (!name) {
            sendErr(res, 400, "VALIDATION_ERROR", "Category name is required.");
            return;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            if (!planHasFeature(planId, "createCategories")) {
              await client.query("ROLLBACK");
              rejectFeature(res, planId, "createCategories", "Create Categories");
              return;
            }
            const cntRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM org_categories WHERE organization_id = $1`,
              [organizationId],
            );
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            const limit = getPlanLimit(planId, "categories");
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "categories", used, limit, "Categories");
              return;
            }
            const ins = await client.query(
              `INSERT INTO org_categories (organization_id, name, parent_id, created_by)
               VALUES ($1, $2, NULL, $3) RETURNING id::text AS id, name`,
              [organizationId, name, userId],
            );
            await client.query("COMMIT");
            res.status(201).json({ category: ins.rows[0] });
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        if (m === "GET" && p === "/subcategories-admin") {
          if (!catalogReady) {
            res.json({ subcategories: [] });
            return;
          }
          const r = await query(
            `SELECT s.id::text AS id, s.name, p.name AS category
               FROM org_categories s
               JOIN org_categories p ON p.id = s.parent_id AND p.organization_id = s.organization_id
              WHERE s.organization_id = $1 AND s.parent_id IS NOT NULL
              ORDER BY p.name ASC, s.name ASC`,
            [organizationId],
          );
          res.json({ subcategories: await mergeSubcategoryRows(organizationId, r.rows) });
          return;
        }

        if (m === "GET" && p.startsWith("/material-subcategories/")) {
          if (!catalogReady) {
            res.json({ subcategories: [] });
            return;
          }
          const catName = decodeURIComponent(p.slice("/material-subcategories/".length));
          const r = await query(
            `SELECT s.name
               FROM org_categories s
               JOIN org_categories p ON p.id = s.parent_id AND p.organization_id = s.organization_id
              WHERE s.organization_id = $1 AND LOWER(p.name) = LOWER($2)
              ORDER BY s.name ASC`,
            [organizationId, catName],
          );
          res.json({ subcategories: await mergeSubcategoryNames(organizationId, catName, r.rows.map((row) => row.name)) });
          return;
        }

        if (m === "POST" && p === "/subcategories") {
          if (!requireCatalogTables()) return;
          const name = text(req.body?.name ?? req.body?.subcategory, 120);
          const categoryName = text(req.body?.category ?? req.body?.categoryName, 120);
          if (!name || !categoryName) {
            sendErr(res, 400, "VALIDATION_ERROR", "Category and subcategory name are required.");
            return;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            if (!planHasFeature(planId, "createCategories")) {
              await client.query("ROLLBACK");
              rejectFeature(res, planId, "createCategories", "Create Subcategories");
              return;
            }
            const parentId = await resolveCategoryIdByName(client, organizationId, categoryName, null, userId);
            if (!parentId) {
              await client.query("ROLLBACK");
              sendErr(res, 400, "VALIDATION_ERROR", `Parent category "${categoryName}" not found.`);
              return;
            }
            const cntRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM org_categories WHERE organization_id = $1`,
              [organizationId],
            );
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            const limit = getPlanLimit(planId, "categories");
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "categories", used, limit, "Categories");
              return;
            }
            const ins = await client.query(
              `INSERT INTO org_categories (organization_id, name, parent_id, created_by)
               VALUES ($1, $2, $3, $4) RETURNING id::text AS id, name`,
              [organizationId, name, parentId, userId],
            );
            await client.query("COMMIT");
            res.status(201).json({ subcategory: { ...ins.rows[0], category: categoryName } });
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        const catDelMatch = p.match(/^\/(?:categories|subcategories)\/(\d+)$/);
        if (catDelMatch && m === "DELETE") {
          if (!requireCatalogTables()) return;
          const planId = await getPlan(organizationId);
          if (!planHasFeature(planId, "manageCategories")) {
            rejectFeature(res, planId, "manageCategories", "Manage Categories");
            return;
          }
          await query(`DELETE FROM org_categories WHERE id = $1 AND organization_id = $2`, [
            Number(catDelMatch[1]),
            organizationId,
          ]);
          res.json({ ok: true });
          return;
        }

        // ---- Shops (org_shops) ----
        if (m === "GET" && (p === "/shops" || p === "/supplier/my-shops")) {
          if (!catalogReady) {
            res.json({ shops: [] });
            return;
          }
          const r = await query(
            `SELECT id::text AS id, name, address AS location, phone AS "contactNumber",
                    city, email, gst_no AS "gstNo", contact_person AS "contactPerson",
                    FALSE AS disabled, created_at
               FROM org_shops
              WHERE organization_id = $1
              ORDER BY id DESC`,
            [organizationId],
          );
          res.json({ shops: await mergeShops(organizationId, r.rows) });
          return;
        }

        if (m === "POST" && p === "/shops") {
          if (!requireCatalogTables()) return;
          const body = req.body ?? {};
          const name = text(body.name, 160);
          if (!name) {
            sendErr(res, 400, "VALIDATION_ERROR", "Shop name is required.");
            return;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            if (!planHasFeature(planId, "manageShops")) {
              await client.query("ROLLBACK");
              rejectFeature(res, planId, "manageShops", "Shops Management");
              return;
            }
            const cntRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM org_shops WHERE organization_id = $1`, [
              organizationId,
            ]);
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            const limit = getPlanLimit(planId, "shops");
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "shops", used, limit, "Shops");
              return;
            }
            const ins = await client.query(
              `INSERT INTO org_shops (organization_id, name, contact_person, phone, email, gst_no, address, city, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               RETURNING id::text AS id, name, address AS location, phone AS "contactNumber",
                         city, email, gst_no AS "gstNo", contact_person AS "contactPerson",
                         FALSE AS disabled, created_at`,
              [
                organizationId,
                name,
                text(body.contactPerson ?? body.contact_person, 120),
                text(body.contactNumber ?? body.phone, 40),
                text(body.email, 160),
                text(body.gstNo ?? body.gst_no, 30),
                text(body.location ?? body.address, 400),
                text(body.city, 100),
                userId,
              ],
            );
            await client.query("COMMIT");
            res.status(201).json({ shop: ins.rows[0] });
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        const shopMatch = p.match(/^\/shops\/(\d+)$/);
        if (shopMatch) {
          const id = Number(shopMatch[1]);
          if (m === "PUT") {
            if (!requireCatalogTables()) return;
            const planId = await getPlan(organizationId);
            if (!planHasFeature(planId, "manageShops")) {
              rejectFeature(res, planId, "manageShops", "Shops Management");
              return;
            }
            const body = req.body ?? {};
            const upd = await query(
              `UPDATE org_shops
                  SET name = COALESCE(NULLIF($3, ''), name),
                      contact_person = $4, phone = $5, email = $6, gst_no = $7, address = $8, city = $9
                WHERE id = $1 AND organization_id = $2
                RETURNING id::text AS id, name, address AS location, phone AS "contactNumber",
                          city, email, gst_no AS "gstNo", contact_person AS "contactPerson",
                          FALSE AS disabled, created_at`,
              [
                id,
                organizationId,
                text(body.name, 160),
                text(body.contactPerson ?? body.contact_person, 120),
                text(body.contactNumber ?? body.phone, 40),
                text(body.email, 160),
                text(body.gstNo ?? body.gst_no, 30),
                text(body.location ?? body.address, 400),
                text(body.city, 100),
              ],
            );
            if (!upd.rows[0]) {
              sendErr(res, 404, "NOT_FOUND", "Shop not found.");
              return;
            }
            res.json({ shop: upd.rows[0] });
            return;
          }
          if (m === "DELETE") {
            if (!requireCatalogTables()) return;
            const planId = await getPlan(organizationId);
            if (!planHasFeature(planId, "manageShops")) {
              rejectFeature(res, planId, "manageShops", "Shops Management");
              return;
            }
            await query(`DELETE FROM org_shops WHERE id = $1 AND organization_id = $2`, [id, organizationId]);
            res.json({ ok: true });
            return;
          }
        }

        // ---- Materials (org_materials) ----
        if (m === "GET" && p === "/materials") {
          if (!catalogReady) {
            res.json({ materials: [] });
            return;
          }
          const r = await query(
            `SELECT m.id::text AS id, m.name, m.code, m.rate::float AS rate, m.unit,
                    COALESCE(c.name, '') AS category, COALESCE(c.name, '') AS category_name,
                    COALESCE(sc.name, '') AS subcategory, COALESCE(sc.name, '') AS "subCategory",
                    COALESCE(sc.name, '') AS subcategory_name,
                    m.shop_id::text AS "shopId", m.shop_id::text AS shop_id,
                    COALESCE(s.name, '') AS shop_name,
                    m.brand AS brandname, m.brand AS "brandName",
                    m.specification AS technicalspecification, m.specification AS "technicalSpecification",
                    m.gst_percent::float AS "gstPercent", FALSE AS disabled, m.created_at
               FROM org_materials m
               LEFT JOIN org_categories c ON c.id = m.category_id AND c.organization_id = m.organization_id
               LEFT JOIN org_categories sc ON sc.id = m.subcategory_id AND sc.organization_id = m.organization_id
               LEFT JOIN org_shops s ON s.id = m.shop_id AND s.organization_id = m.organization_id
              WHERE m.organization_id = $1
              ORDER BY m.id DESC`,
            [organizationId],
          );
          res.json({ materials: await mergeMaterials(organizationId, r.rows) });
          return;
        }

        if (m === "POST" && (p === "/materials" || p === "/material-submissions")) {
          if (!requireCatalogTables()) return;
          const body = req.body ?? {};
          const tpl =
            (await ownTemplateDefaults(organizationId, body.template_id)) ??
            (await sharedTemplateDefaults(organizationId, body.template_id)); // the company's own template, or a shared one
          const name = text(body.name ?? body.material_name ?? tpl?.name, 160);
          const rate = nonNegNum(body.rate, 0);
          if (!name || rate === null) {
            sendErr(res, 400, "VALIDATION_ERROR", "Material name and valid rate are required.");
            return;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            if (!planHasFeature(planId, "createOwnMaterials")) {
              await client.query("ROLLBACK");
              rejectFeature(res, planId, "createOwnMaterials", "Create Materials");
              return;
            }
            const cntRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM org_materials WHERE organization_id = $1`,
              [organizationId],
            );
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            const limit = getPlanLimit(planId, "ownMaterials");
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "ownMaterials", used, limit, "Own Materials");
              return;
            }
            const catId =
              posInt(body.categoryId) ??
              (await resolveCategoryIdByName(client, organizationId, text(body.category ?? tpl?.category, 120), null, userId));
            const subId =
              posInt(body.subcategoryId) ??
              (catId
                ? await resolveCategoryIdByName(
                  client,
                  organizationId,
                  text(body.subcategory ?? body.subCategory ?? tpl?.subcategory, 120),
                  catId,
                  userId,
                )
                : null);
            const shopId =
              posInt(body.shopId ?? body.shop_id) ??
              (await materializeSharedShop(client, organizationId, body.shopId ?? body.shop_id, userId));

            const ins = await client.query(
              `INSERT INTO org_materials
                 (organization_id, name, code, category_id, subcategory_id, shop_id, unit, rate, gst_percent, brand, specification, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               RETURNING id::text AS id, name, code, rate::float AS rate, unit, created_at`,
              [
                organizationId,
                name,
                text(body.code ?? tpl?.code, 60),
                catId,
                subId,
                shopId,
                text(body.unit || "pcs", 30) || "pcs",
                rate,
                nonNegNum(body.gstPercent, 18) ?? 18,
                text(body.brandname ?? body.brandName ?? body.brand, 100),
                text(body.technicalspecification ?? body.technicalSpecification ?? body.specification, 400),
                userId,
              ],
            );
            await client.query("COMMIT");
            res.status(201).json({ material: ins.rows[0] });
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        const matMatch = p.match(/^\/materials\/(\d+)$/);
        if (matMatch) {
          const id = Number(matMatch[1]);
          if (m === "PUT") {
            if (!requireCatalogTables()) return;
            const body = req.body ?? {};
            const client = await pool.connect();
            try {
              await client.query("BEGIN");
              const planId = await lockPlan(client, organizationId);
              if (!planHasFeature(planId, "manageMaterials") && !planHasFeature(planId, "manageCategories")) {
                await client.query("ROLLBACK");
                rejectFeature(res, planId, "manageMaterials", "Manage Materials");
                return;
              }
              const catName = text(body.category, 120);
              const subName = text(body.subcategory ?? body.subCategory, 120);
              const catId = catName ? await resolveCategoryIdByName(client, organizationId, catName, null, userId) : undefined;
              const subId =
                subName && catId ? await resolveCategoryIdByName(client, organizationId, subName, catId, userId) : undefined;

              const upd = await client.query(
                `UPDATE org_materials
                    SET name = COALESCE(NULLIF($3, ''), name),
                        code = COALESCE($4, code),
                        rate = COALESCE($5, rate),
                        unit = COALESCE(NULLIF($6, ''), unit),
                        category_id = CASE WHEN $7::boolean THEN $8 ELSE category_id END,
                        subcategory_id = CASE WHEN $9::boolean THEN $10 ELSE subcategory_id END,
                        brand = COALESCE($11, brand),
                        specification = COALESCE($12, specification)
                  WHERE id = $1 AND organization_id = $2
                  RETURNING id::text AS id, name, code, rate::float AS rate, unit`,
                [
                  id,
                  organizationId,
                  text(body.name, 160),
                  body.code !== undefined ? text(body.code, 60) : null,
                  body.rate !== undefined ? nonNegNum(body.rate, 0) : null,
                  text(body.unit, 30),
                  body.category !== undefined,
                  catId ?? null,
                  body.subcategory !== undefined || body.subCategory !== undefined,
                  subId ?? null,
                  body.brandname !== undefined || body.brandName !== undefined
                    ? text(body.brandname ?? body.brandName, 100)
                    : null,
                  body.technicalspecification !== undefined || body.technicalSpecification !== undefined
                    ? text(body.technicalspecification ?? body.technicalSpecification, 400)
                    : null,
                ],
              );
              if (!upd.rows[0]) {
                await client.query("ROLLBACK");
                sendErr(res, 404, "NOT_FOUND", "Material not found.");
                return;
              }
              await client.query("COMMIT");
              res.json({ material: upd.rows[0] });
            } catch (e) {
              await client.query("ROLLBACK");
              throw e;
            } finally {
              client.release();
            }
            return;
          }
          if (m === "DELETE") {
            if (!requireCatalogTables()) return;
            const planId = await getPlan(organizationId);
            if (!planHasFeature(planId, "manageMaterials")) {
              rejectFeature(res, planId, "manageMaterials", "Manage Materials");
              return;
            }
            await query(`DELETE FROM org_materials WHERE id = $1 AND organization_id = $2`, [id, organizationId]);
            res.json({ ok: true });
            return;
          }
        }

        // ---- Products (org_products) ----
        if (m === "GET" && (p === "/products" || p === "/step11-products")) {
          if (!catalogReady) {
            res.json({ products: [] });
            return;
          }
          const r = await query(
            `SELECT p.id::text AS id, p.name, p.code,
                    COALESCE(c.name, '') AS category, COALESCE(c.name, '') AS category_name,
                    COALESCE(sc.name, '') AS subcategory, COALESCE(sc.name, '') AS subcategory_name,
                    p.unit, p.base_rate::float AS base_rate, p.description,
                    p.items_json AS items, p.created_at
               FROM org_products p
               LEFT JOIN org_categories c ON c.id = p.category_id AND c.organization_id = p.organization_id
               LEFT JOIN org_categories sc ON sc.id = p.subcategory_id AND sc.organization_id = p.organization_id
              WHERE p.organization_id = $1
              ORDER BY p.id DESC`,
            [organizationId],
          );
          res.json({ products: await mergeProducts(organizationId, r.rows) });
          return;
        }

        if (m === "POST" && (p === "/products" || p === "/step11-products")) {
          if (!requireCatalogTables()) return;
          const body = req.body ?? {};
          const name = text(body.name, 160);
          if (!name) {
            sendErr(res, 400, "VALIDATION_ERROR", "Product name is required.");
            return;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const planId = await lockPlan(client, organizationId);
            if (!planHasFeature(planId, "createProduct")) {
              await client.query("ROLLBACK");
              rejectFeature(res, planId, "createProduct", "Create Products");
              return;
            }
            const cntRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM org_products WHERE organization_id = $1`,
              [organizationId],
            );
            const used = Number(cntRes.rows[0]?.cnt ?? 0);
            const limit = getPlanLimit(planId, "products");
            if (limit !== null && used >= limit) {
              await client.query("ROLLBACK");
              rejectLimit(res, planId, "products", used, limit, "Products");
              return;
            }
            const catId =
              posInt(body.categoryId) ??
              (await resolveCategoryIdByName(client, organizationId, text(body.category, 120), null, userId));
            const subId =
              posInt(body.subcategoryId) ??
              (catId
                ? await resolveCategoryIdByName(
                  client,
                  organizationId,
                  text(body.subcategory ?? body.subCategory, 120),
                  catId,
                  userId,
                )
                : null);

            const ins = await client.query(
              `INSERT INTO org_products
                 (organization_id, name, code, category_id, subcategory_id, unit, base_rate, description, items_json, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
               RETURNING id::text AS id, name, code, unit, base_rate::float AS base_rate, description, created_at`,
              [
                organizationId,
                name,
                text(body.code, 60),
                catId,
                subId,
                text(body.unit || "sqft", 30) || "sqft",
                nonNegNum(body.baseRate ?? body.base_rate, 0) ?? 0,
                text(body.description, 500),
                JSON.stringify(Array.isArray(body.items) ? body.items.slice(0, 100) : []),
                userId,
              ],
            );
            await client.query("COMMIT");
            res.status(201).json({ product: ins.rows[0] });
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          } finally {
            client.release();
          }
          return;
        }

        const prodMatch = p.match(/^\/(?:products|step11-products)\/(\d+)$/);
        if (prodMatch) {
          const id = Number(prodMatch[1]);
          if (m === "GET") {
            if (!requireCatalogTables()) return;
            const r = await query(
              `SELECT id::text AS id, name, code, unit, base_rate::float AS base_rate, description, items_json AS items
                 FROM org_products WHERE id = $1 AND organization_id = $2`,
              [id, organizationId],
            );
            if (!r.rows[0]) {
              sendErr(res, 404, "NOT_FOUND", "Product not found.");
              return;
            }
            res.json({ product: r.rows[0] });
            return;
          }
          if (m === "PUT") {
            if (!requireCatalogTables()) return;
            const planId = await getPlan(organizationId);
            if (!planHasFeature(planId, "basicProductEdit") && !planHasFeature(planId, "createProduct")) {
              rejectFeature(res, planId, "basicProductEdit", "Edit Products");
              return;
            }
            const body = req.body ?? {};
            const upd = await query(
              `UPDATE org_products
                  SET name = COALESCE(NULLIF($3, ''), name),
                      unit = COALESCE(NULLIF($4, ''), unit),
                      base_rate = COALESCE($5, base_rate),
                      description = COALESCE($6, description)
                WHERE id = $1 AND organization_id = $2
                RETURNING id::text AS id, name, unit, base_rate::float AS base_rate, description`,
              [
                id,
                organizationId,
                text(body.name, 160),
                text(body.unit, 30),
                body.baseRate !== undefined || body.base_rate !== undefined
                  ? nonNegNum(body.baseRate ?? body.base_rate, 0)
                  : null,
                body.description !== undefined ? text(body.description, 500) : null,
              ],
            );
            if (!upd.rows[0]) {
              sendErr(res, 404, "NOT_FOUND", "Product not found.");
              return;
            }
            res.json({ product: upd.rows[0] });
            return;
          }
          if (m === "DELETE") {
            if (!requireCatalogTables()) return;
            const planId = await getPlan(organizationId);
            if (!planHasFeature(planId, "createProduct")) {
              rejectFeature(res, planId, "createProduct", "Delete Products");
              return;
            }
            await query(`DELETE FROM org_products WHERE id = $1 AND organization_id = $2`, [id, organizationId]);
            res.json({ ok: true });
            return;
          }
        }

        // Strict isolation: an orgToken NEVER falls through to existing Concept Trunk Interiors routes
        sendErr(
          res,
          403,
          "STAGE5_NOT_ENABLED",
          "This module is not enabled for company accounts yet (coming in Stage 5B/5C).",
        );
      } catch (err) {
        console.error(`[org-bridge] ${req.method} ${req.path} failed:`, err);
        sendErr(res, 500, "INTERNAL_ERROR", "Something went wrong. Please try again.");
      }
    })();
  });

  console.log("[org] company API bridge registered");
}