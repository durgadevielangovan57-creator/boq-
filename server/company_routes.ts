/**
 * Company registration and subscription (stage 1). Isolated and additive.
 *
 * - Uses ONE new shared table, saas_companies. No table is created per company.
 * - Never writes to existing BOQ data. Its one read of it is `users`, to stop a
 *   company registering with an email that already has an account.
 * - Plan requests are approved or rejected by a BOQ user with the admin role.
 * - Company tokens are signed with a different secret, so every existing BOQ
 *   route protected by authMiddleware rejects them.
 */
import type { Express, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { comparePasswords, hashPassword, extractTokenFromHeader } from "./auth";
import { authMiddleware, requireRole } from "./middleware";
import { query } from "./db/client";
import { findCompanyPlan } from "../shared/companyPlans";

const secret = () => `${process.env.JWT_SECRET || "your-secret-key-change-in-production"}:company`;
const sign = (companyId: string) => jwt.sign({ companyId }, secret(), { expiresIn: "7d" });

function companyIdFrom(req: Request): string | null {
  const token = extractTokenFromHeader(req.headers.authorization);
  if (!token) return null;
  try {
    return (jwt.verify(token, secret()) as { companyId?: string }).companyId ?? null;
  } catch {
    return null;
  }
}

// Simple in-memory limit on registration and login attempts per IP address
const attempts = new Map<string, { count: number; resetAt: number }>();
function tooMany(req: Request, res: Response): boolean {
  const key = `${req.ip}:${req.path}`;
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return false;
  }
  if (++entry.count <= 20) return false;
  res.status(429).json({ message: "Too many attempts. Please try again later." });
  return true;
}

const COLUMNS = `id::text AS id, company_name AS "companyName", admin_name AS "adminName", email,
  plan_id AS "planId", trial_ends_at AS "trialEndsAt", requested_plan_id AS "requestedPlanId"`;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export async function registerCompanyRoutes(app: Express): Promise<void> {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS saas_companies (
        id SERIAL PRIMARY KEY,
        company_name TEXT NOT NULL,
        admin_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        trial_ends_at TIMESTAMPTZ,
        requested_plan_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
  } catch (err) {
    console.error("[company] could not prepare saas_companies table:", err);
  }

  const fail = (res: Response, where: string, err: unknown) => {
    console.error(`[company] ${where} failed:`, err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  };

  app.post("/api/company/register", async (req, res) => {
    if (tooMany(req, res)) return;
    try {
      const companyName = text(req.body?.companyName);
      const adminName = text(req.body?.adminName);
      const email = text(req.body?.email).toLowerCase();
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const plan = findCompanyPlan(req.body?.planId);

      if (!companyName || !adminName || !/^\S+@\S+\.\S+$/.test(email)) {
        res.status(400).json({ message: "Enter the company name, your name and a valid email" });
        return;
      }
      if (password.length < 8) {
        res.status(400).json({ message: "Password must be at least 8 characters long" });
        return;
      }
      if (!plan) {
        res.status(400).json({ message: "Choose a valid plan" });
        return;
      }

      const existingUser = await query(`SELECT 1 FROM users WHERE LOWER(username) = $1 LIMIT 1`, [email]);
      if (existingUser.rows.length > 0) {
        res.status(409).json({ message: "An account with this email already exists" });
        return;
      }

      const trialEndsAt = plan.trialDays ? new Date(Date.now() + plan.trialDays * 86400000) : null;
      const created = await query(
        `INSERT INTO saas_companies (company_name, admin_name, email, password, plan_id, trial_ends_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING
         RETURNING ${COLUMNS}`,
        [companyName, adminName, email, await hashPassword(password), plan.id, trialEndsAt],
      );
      if (created.rows.length === 0) {
        res.status(409).json({ message: "An account with this email already exists" });
        return;
      }
      res.status(201).json({ token: sign(created.rows[0].id), company: created.rows[0] });
    } catch (err) {
      fail(res, "register", err);
    }
  });

  app.post("/api/company/login", async (req, res) => {
    if (tooMany(req, res)) return;
    try {
      const email = text(req.body?.email).toLowerCase();
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const found = await query(`SELECT ${COLUMNS}, password FROM saas_companies WHERE email = $1`, [email]);
      const row = found.rows[0];
      if (!row || !(await comparePasswords(password, row.password))) {
        res.status(401).json({ message: "Invalid credentials" });
        return;
      }
      const { password: _, ...company } = row;
      res.json({ token: sign(company.id), company });
    } catch (err) {
      fail(res, "login", err);
    }
  });

  // A company can only ever read its own row: the id comes from its signed token
  app.get("/api/company/me", async (req, res) => {
    const id = companyIdFrom(req);
    if (!id) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    try {
      const found = await query(`SELECT ${COLUMNS} FROM saas_companies WHERE id::text = $1`, [id]);
      if (!found.rows[0]) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      res.json({ company: found.rows[0] });
    } catch (err) {
      fail(res, "me", err);
    }
  });

  // Records a request only. The current plan is not changed and nothing is charged.
  app.post("/api/company/plan-request", async (req, res) => {
    const id = companyIdFrom(req);
    if (!id) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    const plan = findCompanyPlan(req.body?.planId);
    if (!plan) {
      res.status(400).json({ message: "Choose a valid plan" });
      return;
    }
    try {
      const updated = await query(
        `UPDATE saas_companies SET requested_plan_id = $2
         WHERE id::text = $1 AND plan_id <> $2 RETURNING ${COLUMNS}`,
        [id, plan.id],
      );
      if (!updated.rows[0]) {
        res.status(400).json({ message: "This is already your plan" });
        return;
      }
      res.json({ company: updated.rows[0] });
    } catch (err) {
      fail(res, "plan-request", err);
    }
  });

  // ---- BOQ admin: review plan requests ----
  const adminOnly = [authMiddleware, requireRole("admin")];

  app.get("/api/admin/company-requests", ...adminOnly, async (_req: Request, res: Response) => {
    try {
      const found = await query(
        `SELECT ${COLUMNS} FROM saas_companies WHERE requested_plan_id IS NOT NULL ORDER BY id`,
      );
      res.json({ requests: found.rows });
    } catch (err) {
      fail(res, "list requests", err);
    }
  });

  // planId must match the pending request, so the admin approves exactly what was shown
  app.post("/api/admin/company-requests/:id/:action", ...adminOnly, async (req: Request, res: Response) => {
    const { id, action } = req.params;
    const plan = findCompanyPlan(req.body?.planId);
    if ((action !== "approve" && action !== "reject") || !plan) {
      res.status(400).json({ message: "Invalid request" });
      return;
    }
    try {
      const change = action === "approve" ? "plan_id = requested_plan_id, trial_ends_at = NULL," : "";
      const updated = await query(
        `UPDATE saas_companies SET ${change} requested_plan_id = NULL
         WHERE id::text = $1 AND requested_plan_id = $2 RETURNING id`,
        [id, plan.id],
      );
      if (!updated.rows[0]) {
        res.status(409).json({ message: "This request has changed. Refresh the page." });
        return;
      }
      console.log(`[company] plan request ${action} for company ${id} by ${req.user?.username}`);
      res.json({ ok: true });
    } catch (err) {
      fail(res, action, err);
    }
  });
}