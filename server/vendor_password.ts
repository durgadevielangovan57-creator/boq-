// Vendor login passwords that staff can view and edit.
// Login still checks the one-way hash in users.password. A second, encrypted copy is kept
// in vendor_password_vault so staff can see the current password on the dashboard.
// Registered BEFORE registerRoutes() in index.ts, so routes.ts does not need to change.
import type { Express, Request, Response, NextFunction } from "express";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "crypto";
import { query } from "./db/client";
import { hashPassword, comparePasswords, extractTokenFromHeader, verifyToken } from "./auth";
import { authMiddleware, requireRole } from "./middleware";
import {
    normalizeEmail, findUserByEmail, linkVendorToShop, vendorEmailProblem,
    setShopVendorEmail, ensureVendorEmailColumn,
} from "./vendor_onboarding";

const STAFF = ["admin", "software_team", "purchase_team"];

// Changing this key makes saved passwords unreadable (logins keep working).
const key = () =>
    createHash("sha256")
        .update(process.env.VENDOR_PASSWORD_KEY || process.env.DATABASE_URL || "")
        .digest();

function encrypt(plain: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(), iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function decrypt(secret: string) {
    try {
        const raw = Buffer.from(secret, "base64");
        const d = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
        d.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    } catch {
        return "";
    }
}

const userByEmail = async (email: string) =>
    (await query(
        "SELECT id::text AS id, password, role FROM users WHERE LOWER(username) = $1 LIMIT 1",
        [normalizeEmail(email)],
    )).rows[0];

async function remember(userId: string, plain: string) {
    await query(
        `INSERT INTO vendor_password_vault (user_id, secret, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET secret = $2, updated_at = now()`,
        [userId, encrypt(plain)],
    );
}

/** After a successful login / signup / password change by a vendor, keep the password they used. */
function capture(emailField: string, passwordField: string) {
    return (req: Request, res: Response, next: NextFunction) => {
        const email = req.body?.[emailField];
        const plain = req.body?.[passwordField];
        res.on("finish", async () => {
            if (res.statusCode >= 300 || typeof email !== "string" || typeof plain !== "string") return;
            try {
                const user = await userByEmail(email);
                // Only save a password that really is the account's current one.
                if (user?.role === "supplier" && (await comparePasswords(plain, user.password))) {
                    await remember(user.id, plain);
                }
            } catch (err) {
                console.error("[vendor-password capture]", err);
            }
        });
        next();
    };
}

/**
 * Staff changed the vendor email of a shop that already has a login: rename that same login,
 * so the vendor keeps the account, shop and password. Returns why it cannot be done, or null.
 */
async function renameVendorLogin(shopId: string, newEmail: string): Promise<string | null> {
    const r = await query(
        `SELECT s.vendor_email, u.id::text AS user_id, u.username
       FROM shops s JOIN users u ON u.id::text = s.owner_id::text
      WHERE s.id::text = $1 AND u.role = 'supplier'`,
        [shopId],
    );
    const login = r.rows[0];
    if (!login) return null;
    if (newEmail === normalizeEmail(login.username) || newEmail === normalizeEmail(login.vendor_email)) return null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return "Enter a valid vendor email address.";
    if (await findUserByEmail(newEmail)) return "This email already belongs to another account.";
    const other = await vendorEmailProblem(newEmail, null);
    if (other) return other;
    await query("UPDATE users SET username = $2 WHERE id::text = $1", [login.user_id, newEmail]);
    await query("UPDATE shops SET vendor_email = $2 WHERE id::text = $1", [shopId, newEmail]);
    return null;
}

export async function registerVendorPasswordRoutes(app: Express) {
    try {
        await ensureVendorEmailColumn();
        await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT false");
        await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ");
        await query(`CREATE TABLE IF NOT EXISTS vendor_password_vault (
      user_id TEXT PRIMARY KEY, secret TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
        // Passwords are no longer temporary: stop asking existing vendors to change them.
        await query("UPDATE users SET must_change_password = false WHERE role = 'supplier' AND must_change_password");
    } catch (err) {
        console.error("[vendor-password] setup failed", err);
    }

    app.post("/api/auth/login", capture("username", "password"));
    app.post("/api/auth/signup", capture("username", "password"));
    app.post("/api/auth/forgot-password", capture("email", "newPassword"));
    app.post("/api/auth/change-temporary-password", capture("username", "newPassword"));

    // Runs before the existing shop update, which would otherwise reject a new email.
    app.put("/api/shops/:id", async (req, res, next) => {
        try {
            const token = extractTokenFromHeader(req.headers.authorization);
            const who = token ? verifyToken(token) : null;
            const email = normalizeEmail(req.body?.vendorEmail);
            if (email && who && STAFF.includes(who.role)) {
                const problem = await renameVendorLogin(String(req.params.id), email);
                if (problem) return res.status(409).json({ message: problem });
            }
            next();
        } catch (err) {
            console.error("[vendor-email change]", err);
            res.status(500).json({ message: "Could not change the vendor email" });
        }
    });

    const staff = [authMiddleware, requireRole(...STAFF)];
    const savedEmail = async (shopId: string) =>
        normalizeEmail((await query("SELECT vendor_email FROM shops WHERE id::text = $1", [shopId])).rows[0]?.vendor_email);

    app.get("/api/shops/:id/vendor-password", ...staff, async (req, res) => {
        try {
            const email = await savedEmail(String(req.params.id));
            const user = email ? await userByEmail(email) : null;
            let password = "";
            if (user?.role === "supplier") {
                const r = await query("SELECT secret FROM vendor_password_vault WHERE user_id = $1", [user.id]);
                const plain = r.rows[0] ? decrypt(r.rows[0].secret) : "";
                if (plain && (await comparePasswords(plain, user.password))) password = plain;
            }
            // res.send, not res.json: the request logger in index.ts prints res.json bodies.
            res.set("Cache-Control", "no-store").type("json")
                .send(JSON.stringify({ email, hasLogin: user?.role === "supplier", password }));
        } catch (err) {
            console.error("[vendor-password read]", err);
            res.status(500).json({ message: "Could not read the password" });
        }
    });

    // Saves the vendor email (if sent) and the password (if sent). Creates the login if needed.
    app.post("/api/shops/:id/vendor-password", ...staff, async (req, res) => {
        try {
            const shopId = String(req.params.id);
            const password = String(req.body?.password ?? "");
            const email = normalizeEmail(req.body?.email) || (await savedEmail(shopId));
            if (password && password.length < 6) return res.status(400).json({ message: "Use at least 6 characters." });
            if (!email) return res.status(400).json({ message: "Save a vendor email for this shop first." });
            const problem = (await renameVendorLogin(shopId, email)) || (await vendorEmailProblem(email, shopId));
            if (problem) return res.status(409).json({ message: problem });
            await setShopVendorEmail(shopId, email);
            if (!password) return res.json({ saved: true });

            let user: { id: string } | null = await findUserByEmail(email);
            const hash = await hashPassword(password);
            if (user) {
                await query("UPDATE users SET password = $2 WHERE id::text = $1", [user.id, hash]);
            } else {
                user = (await query(
                    `INSERT INTO users (id, username, password, role, approved) VALUES ($1,$2,$3,'supplier','approved')
           RETURNING id::text AS id`,
                    [randomUUID(), email, hash],
                )).rows[0];
            }
            await query("UPDATE users SET must_change_password = false WHERE id::text = $1", [user!.id]);
            await remember(user!.id, password);
            await linkVendorToShop(user!.id, email);
            res.json({ saved: true });
        } catch (err) {
            console.error("[vendor-password save]", err);
            res.status(500).json({ message: "Could not save the password" });
        }
    });
}