/**
 * Companies registered through /register-company. Loaded only when SUBSCRIPTIONS_ENABLED=true.
 *
 * Uses only the 3 org_* tables (org_organizations, org_users, org_projects).
 * Never alters or writes to any existing BOQ table.
 * Super-admin review routes read only the signed-in BOQ user's row in `users`
 * to verify role === 'admin' and email === SUPERADMIN_EMAIL.
 * Company tokens use ORG_JWT_SECRET, so existing BOQ routes reject them.
 */
import type { Express, NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { comparePasswords, extractTokenFromHeader, hashPassword } from "./auth";
import { authMiddleware } from "./middleware";
import { pool, query } from "./db/client";
import {
  PLANS,
  PLAN_ORDER,
  getAllowedRolesForPlan,
  getPlanLimit,
  isBillingCycle,
  isPlanId,
  isValidOrgRole,
  planAllowsRole,
  planHasFeature,
  type BillingCycle,
  type LiveFeatureKey,
  type PlanId,
} from "../shared/plans";
import { getOrgCatalogCounts, registerOrgCatalogRoutes } from "./org_catalog_routes";
import { registerOrgShareRoutes } from "./org_share_routes";
import { registerOrgProjectRoutes } from "./org_project_routes";
import { registerOrgZohoConnectRoutes } from "./org_zoho_connect_routes";

type OrgSession = { userId: number; organizationId: number };
type OrgContext = { userId: number; organizationId: number; role: string; email: string; name: string };

const text = (value: unknown, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const currentUsagePeriod = () => new Date().toISOString().slice(0, 7);

function lowestPlanWithFeature(feature: LiveFeatureKey): PlanId | null {
  for (const id of PLAN_ORDER) {
    if (planHasFeature(id, feature)) return id;
  }
  return null;
}

function sendApiError(
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  res.status(status).json({ code, message, ...extra });
}

export async function registerOrgRoutes(app: Express): Promise<void> {
  // Separate secret so existing BOQ logins and JWT_SECRET are untouched
  const secret = process.env.ORG_JWT_SECRET ?? "";
  if (secret.length < 32) {
    console.error("[org] disabled: set ORG_JWT_SECRET (32 characters or more) before enabling subscriptions");
    return;
  }

  const ready = await query(
    `SELECT to_regclass('public.org_organizations') IS NOT NULL
        AND to_regclass('public.org_users') IS NOT NULL
        AND to_regclass('public.org_projects') IS NOT NULL AS ok`,
  );
  if (!ready.rows[0]?.ok) {
    console.error("[org] disabled: company tables are missing. Run script/org-migrate.ts first");
    return;
  }

  const sign = (session: OrgSession) => jwt.sign(session, secret, { expiresIn: "7d" });

  const handle = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) =>
    fn(req, res).catch((err) => {
      console.error(`[org] ${req.method} ${req.path} failed:`, err);
      sendApiError(res, 500, "INTERNAL_ERROR", "Something went wrong. Please try again.");
    });

  const requireOrg = (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const token = extractTokenFromHeader(req.headers.authorization) ?? "";
        const payload = jwt.verify(token, secret) as OrgSession;
        if (!payload?.userId || !payload?.organizationId) {
          sendApiError(res, 401, "UNAUTHORIZED", "Unauthorized");
          return;
        }
        const found = await query(
          `SELECT id, organization_id, role, email, name
             FROM org_users
            WHERE id = $1 AND organization_id = $2`,
          [payload.userId, payload.organizationId],
        );
        const user = found.rows[0];
        if (!user) {
          sendApiError(res, 401, "UNAUTHORIZED", "Unauthorized");
          return;
        }
        res.locals.org = {
          userId: user.id,
          organizationId: user.organization_id,
          role: user.role,
          email: user.email,
          name: user.name,
        } satisfies OrgContext;
        next();
      } catch {
        sendApiError(res, 401, "UNAUTHORIZED", "Unauthorized");
      }
    })();
  };

  const requireOrgAdmin = (_req: Request, res: Response, next: NextFunction) => {
    const org = res.locals.org as OrgContext | undefined;
    if (!org || org.role !== "admin") {
      sendApiError(res, 403, "ORG_ADMIN_REQUIRED", "Only a company admin can perform this action.");
      return;
    }
    next();
  };

  async function verifyBoqSuperAdmin(req: Request): Promise<{ ok: true; email: string } | { ok: false; reason: string }> {
    const configured = (process.env.SUPERADMIN_EMAIL ?? "").trim().toLowerCase();
    if (!configured) {
      return { ok: false, reason: "Super-admin access is not configured (SUPERADMIN_EMAIL is empty)." };
    }
    if (!req.user?.id) {
      return { ok: false, reason: "Authentication required." };
    }
    const found = await query(`SELECT username, role FROM users WHERE id::text = $1 LIMIT 1`, [String(req.user.id)]);
    const row = found.rows[0];
    if (!row || row.role !== "admin" || String(row.username).trim().toLowerCase() !== configured) {
      return { ok: false, reason: "Forbidden: Super-admin access required." };
    }
    return { ok: true, email: String(row.username).trim() };
  }

  const requireSuperAdmin = (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const check = await verifyBoqSuperAdmin(req);
        if (!check.ok) {
          sendApiError(res, 403, "SUPERADMIN_FORBIDDEN", check.reason);
          return;
        }
        res.locals.superadminEmail = check.email;
        next();
      } catch (err) {
        console.error("[org] superadmin check failed:", err);
        sendApiError(res, 500, "INTERNAL_ERROR", "Failed to verify super-admin access.");
      }
    })();
  };

  const attempts = new Map<string, { count: number; resetAt: number }>();
  const limitAttempts = (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    let entry = attempts.get(key);
    if (!entry || entry.resetAt < now) attempts.set(key, (entry = { count: 0, resetAt: now + 15 * 60 * 1000 }));
    if (++entry.count > 20) {
      sendApiError(res, 429, "RATE_LIMITED", "Too many attempts. Please try again later.");
      return;
    }
    next();
  };

  app.get("/api/org/config", (_req, res) => {
    res.json({ enabled: true });
  });

  app.post("/api/org/register", limitAttempts, handle(async (req, res) => {
    const companyName = text(req.body?.companyName);
    const name = text(req.body?.name);
    const email = text(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!companyName || !name || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8) {
      sendApiError(
        res,
        400,
        "VALIDATION_ERROR",
        "Enter company name, your name, a valid email and a password of 8 or more characters",
      );
      return;
    }
    const hash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const org = await client.query(
        `INSERT INTO org_organizations (name, usage_period) VALUES ($1, $2) RETURNING id`,
        [companyName, currentUsagePeriod()],
      );
      const organizationId = org.rows[0].id;
      const user = await client.query(
        `INSERT INTO org_users (organization_id, name, email, password, role)
         VALUES ($1, $2, $3, $4, 'admin') RETURNING id`,
        [organizationId, name, email, hash],
      );
      await client.query("COMMIT");
      res.status(201).json({ token: sign({ userId: user.rows[0].id, organizationId }) });
    } catch (err: any) {
      await client.query("ROLLBACK");
      if (err.code !== "23505") throw err;
      sendApiError(res, 409, "EMAIL_ALREADY_EXISTS", "A company account with this email already exists");
    } finally {
      client.release();
    }
  }));

  app.post("/api/org/login", limitAttempts, handle(async (req, res) => {
    const email = text(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const found = await query(`SELECT id, organization_id, password FROM org_users WHERE email = $1`, [email]);
    const user = found.rows[0];
    if (!user || !(await comparePasswords(password, user.password))) {
      sendApiError(res, 401, "INVALID_CREDENTIALS", "Invalid credentials");
      return;
    }
    res.json({ token: sign({ userId: user.id, organizationId: user.organization_id }) });
  }));

  app.get("/api/org/me", requireOrg, handle(async (_req, res) => {
    const { userId, organizationId } = res.locals.org as OrgContext;
    const found = await query(
      `SELECT u.id AS "userId", u.name, u.email, u.role,
              o.id AS "organizationId", o.name AS "companyName",
              o.plan_id AS "planId", o.billing_cycle AS "billingCycle",
              o.subscription_status AS "subscriptionStatus",
              o.current_period_start AS "currentPeriodStart",
              o.current_period_end AS "currentPeriodEnd",
              o.requested_plan_id AS "requestedPlanId",
              o.requested_billing_cycle AS "requestedBillingCycle",
              o.request_status AS "requestStatus",
              o.requested_at AS "requestedAt",
              o.reviewed_by AS "reviewedBy",
              o.reviewed_at AS "reviewedAt",
              o.usage_period AS "usagePeriod",
              o.sketch_plans_used AS "sketchPlansUsed",
              o.voice_queries_used AS "voiceQueriesUsed",
              (SELECT COUNT(*)::int FROM org_projects p WHERE p.organization_id = o.id) AS "projectCount",
              (SELECT COUNT(*)::int FROM org_users m WHERE m.organization_id = o.id) AS "staffCount",
              (SELECT COALESCE(SUM(project_value), 0)::float FROM org_projects p WHERE p.organization_id = o.id) AS "projectValue"
         FROM org_users u
         JOIN org_organizations o ON o.id = u.organization_id
        WHERE u.id = $1 AND u.organization_id = $2`,
      [userId, organizationId],
    );
    const row = found.rows[0];
    if (!row) {
      sendApiError(res, 401, "UNAUTHORIZED", "Unauthorized");
      return;
    }

    const planId: PlanId = isPlanId(row.planId) ? row.planId : "free";
    const requestedPlanId = typeof row.requestedPlanId === "string" ? row.requestedPlanId : null;
    const plan = PLANS[planId];
    const period = currentUsagePeriod();
    const sketchPlans =
      planId === "free" ? Number(row.sketchPlansUsed || 0) : row.usagePeriod === period ? Number(row.sketchPlansUsed || 0) : 0;
    const voiceQueries = row.usagePeriod === period ? Number(row.voiceQueriesUsed || 0) : 0;
    const catalogCounts = await getOrgCatalogCounts(organizationId);

    res.json({
      userId: row.userId,
      name: row.name,
      email: row.email,
      role: row.role,
      organizationId: row.organizationId,
      companyName: row.companyName,
      planId,
      planName: plan.name,
      billingCycle: row.billingCycle,
      subscriptionStatus: row.subscriptionStatus,
      currentPeriodStart: row.currentPeriodStart,
      currentPeriodEnd: row.currentPeriodEnd,
      limits: plan.limits,
      allowedRoles: getAllowedRolesForPlan(planId),
      features: plan.liveFeatures,
      usage: {
        projects: row.projectCount,
        staffUsers: row.staffCount,
        sketchPlans,
        voiceQueries,
        categories: catalogCounts.categories,
        shops: catalogCounts.shops,
        materials: catalogCounts.materials,
        products: catalogCounts.products,
        usagePeriod: period,
      },
      catalogReady: catalogCounts.catalogReady,
      projectCount: row.projectCount,
      staffCount: row.staffCount,
      projectValue: row.projectValue,
      latestRequest: requestedPlanId
        ? {
          requestedPlanId,
          requestedPlanName: isPlanId(requestedPlanId) ? PLANS[requestedPlanId].name : requestedPlanId,
          requestedBillingCycle: row.requestedBillingCycle,
          status: row.requestStatus,
          requestedAt: row.requestedAt,
          reviewedBy: row.reviewedBy,
          reviewedAt: row.reviewedAt,
        }
        : null,
    });
  }));

  app.get("/api/org/plans", requireOrg, (_req, res) => {
    res.json({
      plans: PLAN_ORDER.map((id) => ({
        ...PLANS[id],
        allowedRoles: getAllowedRolesForPlan(id),
      })),
    });
  });

  const PROJECT_COLUMNS = `id, name, client, gst_no AS "gstNo", location, billing_address AS "billingAddress",
    target_budget::float AS "targetBudget", project_value::float AS "projectValue", created_at AS "createdAt"`;

  app.get("/api/org/projects", requireOrg, handle(async (_req, res) => {
    const { organizationId } = res.locals.org as OrgContext;
    const found = await query(
      `SELECT ${PROJECT_COLUMNS} FROM org_projects WHERE organization_id = $1 ORDER BY id DESC`,
      [organizationId],
    );
    res.json({ projects: found.rows });
  }));

  app.post("/api/org/projects", requireOrg, handle(async (req, res) => {
    const { userId, organizationId } = res.locals.org as OrgContext;
    const body = req.body ?? {};
    const name = text(body.name);
    const amount = (value: unknown) => (value === "" || value == null ? null : Number(value));
    const budget = amount(body.targetBudget);
    const value = amount(body.projectValue);
    if (!name) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Project name is required");
      return;
    }
    if ([budget, value].some((n) => n !== null && (!Number.isFinite(n) || n < 0 || n >= 1e12))) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Budget and value must be valid positive numbers");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const orgRes = await client.query(
        `SELECT plan_id FROM org_organizations WHERE id = $1 FOR UPDATE`,
        [organizationId],
      );
      const rawPlan = orgRes.rows[0]?.plan_id;
      const planId: PlanId = isPlanId(rawPlan) ? rawPlan : "free";
      const limit = getPlanLimit(planId, "activeProjects");

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM org_projects WHERE organization_id = $1`,
        [organizationId],
      );
      const used = Number(countRes.rows[0]?.cnt ?? 0);

      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        sendApiError(
          res,
          403,
          "PLAN_LIMIT_REACHED",
          `Project limit reached (${used}/${limit}) on the ${PLANS[planId].name} plan. Request an upgrade to create more projects.`,
          { resource: "projects", limit, used, planId },
        );
        return;
      }

      const created = await client.query(
        `INSERT INTO org_projects
           (organization_id, name, client, gst_no, location, billing_address, target_budget, project_value, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${PROJECT_COLUMNS}`,
        [
          organizationId,
          name,
          text(body.client),
          text(body.gstNo, 30),
          text(body.location),
          text(body.billingAddress, 500),
          budget,
          value,
          userId,
        ],
      );
      await client.query("COMMIT");
      res.status(201).json({ project: created.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  // Feature-gated CSV export of org projects (Starter+ via excelExport)
  app.get("/api/org/projects/export", requireOrg, handle(async (_req, res) => {
    const { organizationId } = res.locals.org as OrgContext;
    const orgRes = await query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]);
    const rawPlan = orgRes.rows[0]?.plan_id;
    const planId: PlanId = isPlanId(rawPlan) ? rawPlan : "free";

    if (!planHasFeature(planId, "excelExport")) {
      const requiredPlan = lowestPlanWithFeature("excelExport") ?? "starter";
      sendApiError(
        res,
        403,
        "FEATURE_NOT_AVAILABLE",
        `Project export is not available on the ${PLANS[planId].name} plan. Upgrade to ${PLANS[requiredPlan].name} or higher.`,
        { feature: "excelExport", planId, requiredPlan },
      );
      return;
    }

    const found = await query(
      `SELECT ${PROJECT_COLUMNS} FROM org_projects WHERE organization_id = $1 ORDER BY id DESC`,
      [organizationId],
    );
    const csvEscape = (v: unknown) => {
      const s = v == null ? "" : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ["ID", "Name", "Client", "GST No", "Location", "Target Budget", "Project Value", "Created At"];
    const lines = [
      header.join(","),
      ...found.rows.map((p) =>
        [p.id, p.name, p.client, p.gstNo, p.location, p.targetBudget ?? "", p.projectValue ?? "", p.createdAt]
          .map(csvEscape)
          .join(","),
      ),
    ];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="org-projects.csv"');
    res.send(lines.join("\n"));
  }));

  // ---- Staff management ----
  app.get("/api/org/staff", requireOrg, handle(async (_req, res) => {
    const { organizationId } = res.locals.org as OrgContext;
    const [orgRes, staffRes] = await Promise.all([
      query(`SELECT plan_id FROM org_organizations WHERE id = $1`, [organizationId]),
      query(
        `SELECT id, name, email, role, created_at AS "createdAt"
           FROM org_users
          WHERE organization_id = $1
          ORDER BY id ASC`,
        [organizationId],
      ),
    ]);
    const rawPlan = orgRes.rows[0]?.plan_id;
    const planId: PlanId = isPlanId(rawPlan) ? rawPlan : "free";
    res.json({
      staff: staffRes.rows,
      planId,
      allowedRoles: getAllowedRolesForPlan(planId),
      limit: getPlanLimit(planId, "staffUsers"),
      used: staffRes.rows.length,
    });
  }));

  app.post("/api/org/staff", requireOrg, requireOrgAdmin, handle(async (req, res) => {
    const { organizationId } = res.locals.org as OrgContext;
    const name = text(req.body?.name);
    const email = text(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const role = text(req.body?.role || "user", 50);

    if (!name || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8) {
      sendApiError(
        res,
        400,
        "VALIDATION_ERROR",
        "Enter staff name, a valid email, and a password of 8 or more characters",
      );
      return;
    }

    if (!isValidOrgRole(role)) {
      sendApiError(res, 400, "INVALID_ROLE", `Unknown role: ${role}`);
      return;
    }

    const hash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const orgRes = await client.query(
        `SELECT plan_id FROM org_organizations WHERE id = $1 FOR UPDATE`,
        [organizationId],
      );
      const rawPlan = orgRes.rows[0]?.plan_id;
      const planId: PlanId = isPlanId(rawPlan) ? rawPlan : "free";
      const allowedRoles = getAllowedRolesForPlan(planId);

      if (!planAllowsRole(planId, role)) {
        await client.query("ROLLBACK");
        sendApiError(
          res,
          403,
          "ROLE_NOT_ALLOWED",
          `The role "${role}" is not allowed on the ${PLANS[planId].name} plan.`,
          { role, planId, allowedRoles },
        );
        return;
      }

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM org_users WHERE organization_id = $1`,
        [organizationId],
      );
      const used = Number(countRes.rows[0]?.cnt ?? 0);
      const limit = getPlanLimit(planId, "staffUsers");

      if (limit !== null && used >= limit) {
        await client.query("ROLLBACK");
        sendApiError(
          res,
          403,
          "PLAN_LIMIT_REACHED",
          `Staff user limit reached (${used}/${limit}) on the ${PLANS[planId].name} plan. Request an upgrade to add more staff.`,
          { resource: "staffUsers", limit, used, planId },
        );
        return;
      }

      const created = await client.query(
        `INSERT INTO org_users (organization_id, name, email, password, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, email, role, created_at AS "createdAt"`,
        [organizationId, name, email, hash, role],
      );
      await client.query("COMMIT");
      res.status(201).json({ staffMember: created.rows[0] });
    } catch (err: any) {
      await client.query("ROLLBACK");
      if (err.code !== "23505") throw err;
      sendApiError(res, 409, "EMAIL_ALREADY_EXISTS", "A user with this email already exists");
    } finally {
      client.release();
    }
  }));

  // ---- Company plan change requests (upgrade, downgrade, or cycle switch; one pending at a time) ----
  app.post("/api/org/plan-request", requireOrg, requireOrgAdmin, handle(async (req, res) => {
    const { userId, organizationId } = res.locals.org as OrgContext;
    const requestedPlanId = req.body?.planId;
    const requestedBillingCycle: BillingCycle = req.body?.billingCycle == null ? "monthly" : req.body.billingCycle;

    if (!isPlanId(requestedPlanId)) {
      sendApiError(res, 400, "INVALID_PLAN", "Choose a valid subscription plan");
      return;
    }
    if (!isBillingCycle(requestedBillingCycle)) {
      sendApiError(res, 400, "INVALID_PLAN", "Billing cycle must be monthly or annual");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const orgRes = await client.query(
        `SELECT plan_id, billing_cycle, request_status FROM org_organizations WHERE id = $1 FOR UPDATE`,
        [organizationId],
      );
      const org = orgRes.rows[0];
      if (!org) {
        await client.query("ROLLBACK");
        sendApiError(res, 404, "NOT_FOUND", "Organization not found");
        return;
      }

      const currentPlanId: PlanId = isPlanId(org.plan_id) ? org.plan_id : "free";
      const currentCycle: BillingCycle = isBillingCycle(org.billing_cycle) ? org.billing_cycle : "monthly";
      if (org.request_status === "pending") {
        await client.query("ROLLBACK");
        sendApiError(
          res,
          409,
          "PENDING_REQUEST_EXISTS",
          "You already have a pending plan change request. Wait for review before submitting another.",
        );
        return;
      }

      if (requestedPlanId === currentPlanId && requestedBillingCycle === currentCycle) {
        await client.query("ROLLBACK");
        sendApiError(
          res,
          400,
          "INVALID_PLAN",
          `You are already on the ${PLANS[currentPlanId].name} (${currentCycle}) plan.`,
        );
        return;
      }

      const updated = await client.query(
        `UPDATE org_organizations
            SET requested_plan_id = $2,
                requested_billing_cycle = $3,
                request_status = 'pending',
                requested_by = $4,
                requested_at = NOW(),
                reviewed_by = NULL,
                reviewed_at = NULL
          WHERE id = $1
          RETURNING requested_plan_id AS "requestedPlanId",
                    requested_billing_cycle AS "requestedBillingCycle",
                    request_status AS status,
                    requested_at AS "requestedAt"`,
        [organizationId, requestedPlanId, requestedBillingCycle, userId],
      );
      await client.query("COMMIT");
      res.status(201).json({
        request: {
          ...updated.rows[0],
          requestedPlanName: PLANS[requestedPlanId].name,
        },
      });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  // ---- Super-admin routes (existing BOQ admin with SUPERADMIN_EMAIL only) ----
  app.get("/api/org/superadmin/status", authMiddleware, handle(async (req, res) => {
    const check = await verifyBoqSuperAdmin(req);
    res.json({ isSuperAdmin: check.ok });
  }));

  app.get("/api/org/superadmin/requests", authMiddleware, requireSuperAdmin, handle(async (_req, res) => {
    const found = await query(
      `SELECT o.id,
              o.name AS "companyName",
              o.plan_id AS "planId",
              o.billing_cycle AS "billingCycle",
              o.requested_plan_id AS "requestedPlanId",
              o.requested_billing_cycle AS "requestedBillingCycle",
              o.request_status AS "requestStatus",
              o.requested_at AS "requestedAt",
              o.reviewed_by AS "reviewedBy",
              o.reviewed_at AS "reviewedAt",
              (SELECT u.name FROM org_users u WHERE u.organization_id = o.id AND u.role = 'admin' ORDER BY u.id ASC LIMIT 1) AS "adminName",
              (SELECT u.email FROM org_users u WHERE u.organization_id = o.id AND u.role = 'admin' ORDER BY u.id ASC LIMIT 1) AS "adminEmail",
              (SELECT COUNT(*)::int FROM org_projects p WHERE p.organization_id = o.id) AS "projectCount",
              (SELECT COUNT(*)::int FROM org_users m WHERE m.organization_id = o.id) AS "staffCount"
         FROM org_organizations o
        WHERE o.request_status IS NOT NULL
        ORDER BY CASE WHEN o.request_status = 'pending' THEN 0 ELSE 1 END,
                 o.requested_at DESC NULLS LAST,
                 o.id DESC`,
    );
    res.json({ requests: found.rows });
  }));

  app.post("/api/org/superadmin/requests/:orgId/:action", authMiddleware, requireSuperAdmin, handle(async (req, res) => {
    const orgId = Number(req.params.orgId);
    const action = req.params.action;
    const expectedPlanId = req.body?.planId;
    const reviewer = String(res.locals.superadminEmail || "");

    if (!Number.isInteger(orgId) || orgId <= 0 || (action !== "approve" && action !== "reject")) {
      sendApiError(res, 400, "VALIDATION_ERROR", "Invalid organization or action");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const orgRes = await client.query(
        `SELECT id, name, plan_id, requested_plan_id, requested_billing_cycle, request_status
           FROM org_organizations
          WHERE id = $1 FOR UPDATE`,
        [orgId],
      );
      const org = orgRes.rows[0];
      if (!org || org.request_status !== "pending" || !isPlanId(org.requested_plan_id)) {
        await client.query("ROLLBACK");
        sendApiError(res, 409, "NO_PENDING_REQUEST", "No pending plan request found for this company.");
        return;
      }

      if (expectedPlanId && expectedPlanId !== org.requested_plan_id) {
        await client.query("ROLLBACK");
        sendApiError(res, 409, "NO_PENDING_REQUEST", "This request has changed. Refresh the page.");
        return;
      }

      if (action === "approve") {
        const nextCycle: BillingCycle = isBillingCycle(org.requested_billing_cycle)
          ? org.requested_billing_cycle
          : "monthly";
        const updated = await client.query(
          `UPDATE org_organizations
              SET plan_id = requested_plan_id,
                  billing_cycle = $2,
                  subscription_status = 'active',
                  current_period_start = NOW(),
                  current_period_end = CASE WHEN $2 = 'annual'
                    THEN NOW() + INTERVAL '1 year'
                    ELSE NOW() + INTERVAL '1 month'
                  END,
                  request_status = 'approved',
                  reviewed_by = $3,
                  reviewed_at = NOW()
            WHERE id = $1
            RETURNING id, name AS "companyName", plan_id AS "planId", billing_cycle AS "billingCycle",
                      request_status AS "requestStatus", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`,
          [orgId, nextCycle, reviewer],
        );
        await client.query("COMMIT");
        console.log(`[org] plan request approved for org=${orgId} (${org.requested_plan_id}) by ${reviewer}`);
        res.json({ ok: true, organization: updated.rows[0] });
        return;
      }

      const updated = await client.query(
        `UPDATE org_organizations
            SET request_status = 'rejected',
                reviewed_by = $2,
                reviewed_at = NOW()
          WHERE id = $1
          RETURNING id, name AS "companyName", plan_id AS "planId", billing_cycle AS "billingCycle",
                    request_status AS "requestStatus", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`,
        [orgId, reviewer],
      );
      await client.query("COMMIT");
      console.log(`[org] plan request rejected for org=${orgId} (${org.requested_plan_id}) by ${reviewer}`);
      res.json({ ok: true, organization: updated.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }));

  registerOrgCatalogRoutes(app, { requireOrg, handle, sendApiError });
  registerOrgShareRoutes(app, { requireSuperAdmin: [authMiddleware, requireSuperAdmin], handle, sendApiError });
  registerOrgProjectRoutes(app, { requireSuperAdmin: [authMiddleware, requireSuperAdmin], handle, sendApiError });
  registerOrgZohoConnectRoutes(app, { secret, requireOrg, requireOrgAdmin, handle, sendApiError });

  console.log("[org] company subscription routes registered");
}