import type { Express, Request, Response } from "express";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { clearAccessCfgCache } from "./access_gate";

/**
 * =====================================================================
 * ROLES & PERMISSIONS (Zoho-Books style) — isolated, additive module
 * ---------------------------------------------------------------------
 * - NO new tables. All roles, their permission grids and the user->role
 *   assignments are stored as ONE JSON row in the existing table
 *   `global_settings` (id = 'access_roles_config').
 * - A role = name + a grid of modules x actions (view/create/edit/delete/approve).
 * - Assigning a role to a user copies the role's "view" modules into the
 *   EXISTING user_sidebar_permissions (+ user_management_registry), so the
 *   current sidebar/page-access logic works unchanged.
 * - Un-assigning a user removes those rows again -> the user goes back to the
 *   normal default access of his base role.
 * - admin / software_team always keep full access and cannot be assigned.
 * - create/edit/delete/approve ticks are enforced by access_gate.ts (route ->
 *   module/action table, applies only to users who hold a custom role) and are
 *   exposed through GET /api/access-roles/my-access for the UI (lib/access.tsx).
 *
 *   GET    /api/access-roles
 *   GET    /api/access-roles/users
 *   GET    /api/access-roles/my-access
 *   GET    /api/access-roles/:id
 *   POST   /api/access-roles
 *   PUT    /api/access-roles/:id
 *   POST   /api/access-roles/:id/clone
 *   DELETE /api/access-roles/:id
 *   POST   /api/access-roles/:id/assign     { userIds: string[] }
 *   POST   /api/access-roles/:id/unassign   { userIds: string[] }
 * =====================================================================
 */

const ACTIONS = ["view", "create", "edit", "delete", "approve"] as const;
type Action = (typeof ACTIONS)[number];
type PermMap = Record<string, Record<Action, boolean>>;

interface Role {
  id: string;
  name: string;
  description: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  permissions: PermMap;
}
interface Config {
  roles: Role[];
  assignments: Record<string, { roleId: string; assigned_by: string | null; assigned_at: string }>;
}

const CFG_ID = "access_roles_config";
const KEY_RE = /^[a-z0-9_]+$/;
const FULL_ACCESS_ROLES = ["admin", "software_team"];

function cleanPerms(input: any): PermMap {
  const out: PermMap = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, raw] of Object.entries(input)) {
    if (!KEY_RE.test(key) || !raw || typeof raw !== "object") continue;
    const p: any = raw;
    const row: Record<Action, boolean> = {
      view: !!p.view,
      create: !!p.create,
      edit: !!p.edit,
      delete: !!p.delete,
      approve: !!p.approve,
    };
    // any action implies the page must be visible
    if (row.create || row.edit || row.delete || row.approve) row.view = true;
    if (ACTIONS.some((a) => row[a])) out[key] = row;
  }
  return out;
}

// ---- storage: one JSON row in the existing global_settings table ----------
async function loadCfg(): Promise<Config> {
  const r = await query(`SELECT value FROM global_settings WHERE id = $1`, [CFG_ID]);
  let v: any = r.rows[0]?.value;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = null; } }
  return {
    roles: Array.isArray(v?.roles) ? v.roles : [],
    assignments: v?.assignments && typeof v.assignments === "object" ? v.assignments : {},
  };
}

async function saveCfg(cfg: Config) {
  clearAccessCfgCache();
  await query(
    `INSERT INTO global_settings (id, value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [CFG_ID, JSON.stringify(cfg)],
  );
}

// serialise read-modify-write cycles so two clicks can never overwrite each other
let chain: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(() => fn());
  chain = run.then(() => undefined, () => undefined);
  return run;
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---- bridge to the EXISTING per-user permission tables --------------------
/** Copy the role's "view" modules into the existing per-user permission tables. */
async function syncUser(userId: string, role: Role) {
  const modules = Object.entries(role.permissions).filter(([, p]) => p.view).map(([k]) => k);
  await query(
    `INSERT INTO user_management_registry (user_id, is_custom_managed)
     VALUES ($1, TRUE) ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  await query(`DELETE FROM user_sidebar_permissions WHERE user_id = $1`, [userId]);
  for (const m of modules) {
    await query(
      `INSERT INTO user_sidebar_permissions (user_id, module_name)
       VALUES ($1, $2) ON CONFLICT (user_id, module_name) DO NOTHING`,
      [userId, m],
    );
  }
}

/** Return a user to his normal default access. */
async function clearUser(userId: string) {
  await query(`DELETE FROM user_sidebar_permissions WHERE user_id = $1`, [userId]);
  await query(`DELETE FROM user_management_registry WHERE user_id = $1`, [userId]);
}

const nameTaken = (cfg: Config, name: string, exceptId?: string) =>
  cfg.roles.some((r) => r.id !== exceptId && r.name.trim().toLowerCase() === name.trim().toLowerCase());

const userIdsOf = (body: any): string[] =>
  Array.isArray(body?.userIds) ? body.userIds.map(String) : [];

function fail(res: Response, err: any, fallback: string) {
  if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
  console.error(`[access-roles] ${fallback}:`, err);
  return res.status(500).json({ message: fallback });
}

export async function registerAccessRolesRoutes(app: Express) {
  try {
    // same definition the app already uses for this table (no new table)
    await query(`
      CREATE TABLE IF NOT EXISTS global_settings (
        id VARCHAR(50) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[access-roles] routes registered");
  } catch (err: any) {
    console.warn("[access-roles] Could not verify global_settings:", err?.message || err);
  }

  const adminOnly = [authMiddleware, requireRole("admin")];

  // ---- list roles -------------------------------------------------
  app.get("/api/access-roles", ...adminOnly, async (_req: Request, res: Response) => {
    try {
      const cfg = await loadCfg();
      const roles = cfg.roles
        .map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          created_at: r.created_at,
          user_count: Object.values(cfg.assignments).filter((a) => a.roleId === r.id).length,
          module_count: Object.values(r.permissions || {}).filter((p) => p.view).length,
        }))
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      res.json({ roles });
    } catch (err) { fail(res, err, "Failed to load roles"); }
  });

  // ---- users (for the assign dialog) ------------------------------
  app.get("/api/access-roles/users", ...adminOnly, async (_req: Request, res: Response) => {
    try {
      const cfg = await loadCfg();
      const r = await query(
        `SELECT id::text AS id, username, role, full_name
           FROM users WHERE role <> ALL($1::text[]) ORDER BY LOWER(username)`,
        [FULL_ACCESS_ROLES],
      );
      const users = r.rows.map((u: any) => {
        const a = cfg.assignments[u.id];
        const role = a ? cfg.roles.find((x) => x.id === a.roleId) : undefined;
        return { ...u, role_id: role?.id || null, role_name: role?.name || null };
      });
      res.json({ users });
    } catch (err) { fail(res, err, "Failed to load users"); }
  });

  // ---- my access (any logged-in user) -----------------------------
  app.get("/api/access-roles/my-access", authMiddleware, async (req: Request, res: Response) => {
    try {
      if (!req.user) return res.status(401).json({ message: "Unauthorized" });
      const cfg = await loadCfg();
      const a = cfg.assignments[String(req.user.id)];
      const role = a ? cfg.roles.find((r) => r.id === a.roleId) : undefined;
      if (!role) return res.json({ role: null, permissions: {} });
      res.json({ role: { id: role.id, name: role.name }, permissions: role.permissions });
    } catch (err) { fail(res, err, "Failed to load access"); }
  });

  // ---- one role (with permissions + users) ------------------------
  app.get("/api/access-roles/:id", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const cfg = await loadCfg();
      const role = cfg.roles.find((r) => r.id === req.params.id);
      if (!role) throw new HttpError(404, "Role not found");
      const ids = Object.entries(cfg.assignments).filter(([, a]) => a.roleId === role.id).map(([uid]) => uid);
      const users = ids.length
        ? (await query(
          `SELECT id::text AS id, username, role, full_name FROM users
              WHERE id::text = ANY($1::text[]) ORDER BY LOWER(username)`,
          [ids],
        )).rows.map((u: any) => ({ ...u, assigned_at: cfg.assignments[u.id]?.assigned_at }))
        : [];
      res.json({
        role: { id: role.id, name: role.name, description: role.description, created_at: role.created_at },
        permissions: role.permissions || {},
        users,
      });
    } catch (err) { fail(res, err, "Failed to load role"); }
  });

  // ---- create -----------------------------------------------------
  app.post("/api/access-roles", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name || "").trim();
      const description = String(req.body?.description || "").trim();
      if (!name) throw new HttpError(400, "Role name is required");
      const role = await withLock(async () => {
        const cfg = await loadCfg();
        if (nameTaken(cfg, name)) throw new HttpError(409, "A role with this name already exists");
        const now = new Date().toISOString();
        const r: Role = {
          id: randomUUID(), name, description: description || null, created_by: req.user?.id ? String(req.user.id) : null,
          created_at: now, updated_at: now, permissions: cleanPerms(req.body?.permissions),
        };
        cfg.roles.push(r);
        await saveCfg(cfg);
        return r;
      });
      res.json({ role: { id: role.id, name: role.name, description: role.description } });
    } catch (err) { fail(res, err, "Failed to create role"); }
  });

  // ---- update (name / description / permissions) ------------------
  app.put("/api/access-roles/:id", ...adminOnly, async (req: Request, res: Response) => {
    try {
      await withLock(async () => {
        const cfg = await loadCfg();
        const role = cfg.roles.find((r) => r.id === req.params.id);
        if (!role) throw new HttpError(404, "Role not found");

        if (req.body?.name !== undefined) {
          const name = String(req.body.name).trim();
          if (!name) throw new HttpError(400, "Role name is required");
          if (nameTaken(cfg, name, role.id)) throw new HttpError(409, "A role with this name already exists");
          role.name = name;
        }
        if (req.body?.description !== undefined) role.description = String(req.body.description).trim() || null;
        const permsChanged = req.body?.permissions !== undefined;
        if (permsChanged) role.permissions = cleanPerms(req.body.permissions);
        role.updated_at = new Date().toISOString();
        await saveCfg(cfg);

        if (permsChanged) {
          // refresh everybody who has this role
          for (const [uid, a] of Object.entries(cfg.assignments)) {
            if (a.roleId === role.id) await syncUser(uid, role);
          }
        }
      });
      res.json({ message: "Role saved" });
    } catch (err) { fail(res, err, "Failed to save role"); }
  });

  // ---- clone ------------------------------------------------------
  app.post("/api/access-roles/:id/clone", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const role = await withLock(async () => {
        const cfg = await loadCfg();
        const src = cfg.roles.find((r) => r.id === req.params.id);
        if (!src) throw new HttpError(404, "Role not found");
        const name = String(req.body?.name || `${src.name} (Copy)`).trim();
        if (nameTaken(cfg, name)) throw new HttpError(409, "A role with this name already exists");
        const now = new Date().toISOString();
        const r: Role = {
          id: randomUUID(), name, description: src.description, created_by: req.user?.id ? String(req.user.id) : null,
          created_at: now, updated_at: now, permissions: JSON.parse(JSON.stringify(src.permissions || {})),
        };
        cfg.roles.push(r);
        await saveCfg(cfg);
        return r;
      });
      res.json({ role: { id: role.id, name: role.name } });
    } catch (err) { fail(res, err, "Failed to clone role"); }
  });

  // ---- delete (members go back to default access) -----------------
  app.delete("/api/access-roles/:id", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const count = await withLock(async () => {
        const cfg = await loadCfg();
        if (!cfg.roles.some((r) => r.id === req.params.id)) throw new HttpError(404, "Role not found");
        const members = Object.entries(cfg.assignments).filter(([, a]) => a.roleId === req.params.id).map(([uid]) => uid);
        cfg.roles = cfg.roles.filter((r) => r.id !== req.params.id);
        for (const uid of members) delete cfg.assignments[uid];
        await saveCfg(cfg);
        for (const uid of members) await clearUser(uid);
        return members.length;
      });
      res.json({ message: "Role deleted", unassigned: count });
    } catch (err) { fail(res, err, "Failed to delete role"); }
  });

  // ---- assign users -----------------------------------------------
  app.post("/api/access-roles/:id/assign", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const userIds = userIdsOf(req.body);
      if (userIds.length === 0) throw new HttpError(400, "Select at least one user");
      const result = await withLock(async () => {
        const cfg = await loadCfg();
        const role = cfg.roles.find((r) => r.id === req.params.id);
        if (!role) throw new HttpError(404, "Role not found");
        const valid = await query(
          `SELECT id::text AS id FROM users WHERE id::text = ANY($1::text[]) AND role <> ALL($2::text[])`,
          [userIds, FULL_ACCESS_ROLES],
        );
        const now = new Date().toISOString();
        for (const u of valid.rows) {
          cfg.assignments[u.id] = { roleId: role.id, assigned_by: req.user?.id ? String(req.user.id) : null, assigned_at: now };
        }
        await saveCfg(cfg);
        for (const u of valid.rows) await syncUser(u.id, role);
        return { assigned: valid.rows.length, skipped: userIds.length - valid.rows.length };
      });
      res.json(result);
    } catch (err) { fail(res, err, "Failed to assign users"); }
  });

  // ---- unassign users ---------------------------------------------
  app.post("/api/access-roles/:id/unassign", ...adminOnly, async (req: Request, res: Response) => {
    try {
      const userIds = userIdsOf(req.body);
      if (userIds.length === 0) throw new HttpError(400, "Select at least one user");
      const count = await withLock(async () => {
        const cfg = await loadCfg();
        const inRole = userIds.filter((uid) => cfg.assignments[uid]?.roleId === req.params.id);
        for (const uid of inRole) delete cfg.assignments[uid];
        await saveCfg(cfg);
        for (const uid of inRole) await clearUser(uid);
        return inRole.length;
      });
      res.json({ unassigned: count });
    } catch (err) { fail(res, err, "Failed to remove users"); }
  });
}