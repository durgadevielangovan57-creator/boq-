// Vendor <-> shop onboarding. A shop is tied to a vendor login by shops.vendor_email,
// so one business is one shop record and one approval.
import type { Express, Request } from "express";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { extractTokenFromHeader, verifyToken, hashPassword, comparePasswords } from "./auth";
import { authMiddleware, requireRole } from "./middleware";

const STAFF = ["admin", "software_team", "purchase_team"];

export const normalizeEmail = (v: unknown) => String(v ?? "").trim().toLowerCase();

// Hides archived / trashed shops.
const LIVE = `NOT EXISTS (SELECT 1 FROM archive_records ar WHERE ar.module = 'shops'
  AND ar.origin_id = s.id::text AND ar.status IN ('archived','trashed'))`;

export async function ensureVendorEmailColumn() {
    await query("ALTER TABLE shops ADD COLUMN IF NOT EXISTS vendor_email TEXT");
}

/** vendor_email is only for staff: the shop list endpoints are public. */
export function canSeeVendorEmail(req: Request) {
    const token = extractTokenFromHeader(req.headers.authorization);
    const user = token ? verifyToken(token) : null;
    return !!user && STAFF.includes(user.role);
}

export function shopForViewer<T extends Record<string, any>>(req: Request, row: T): T {
    if (!row || canSeeVendorEmail(req)) return row;
    const { vendor_email: _hidden, ...rest } = row;
    return rest as T;
}

export async function findUserByEmail(email: string) {
    const r = await query(
        "SELECT id::text AS id, username, role, approved FROM users WHERE LOWER(username) = $1 LIMIT 1",
        [normalizeEmail(email)],
    );
    return r.rows[0] || null;
}

export async function findShopByVendorEmail(email: string) {
    const r = await query(
        `SELECT s.id::text AS id, s.name, s.city, s.location, s.owner_id::text AS owner_id,
            u.role AS owner_role, LOWER(u.username) AS owner_email
       FROM shops s LEFT JOIN users u ON u.id::text = s.owner_id::text
      WHERE LOWER(s.vendor_email) = $1 AND ${LIVE} LIMIT 1`,
        [normalizeEmail(email)],
    );
    return r.rows[0] || null;
}

/** Why this email cannot be put on this shop (null = it can). shopId is null for a new shop. */
export async function vendorEmailProblem(email: string, shopId: string | null): Promise<string | null> {
    const clean = normalizeEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return "Enter a valid vendor email address.";

    const other = await query(
        `SELECT s.name FROM shops s WHERE LOWER(s.vendor_email) = $1 AND s.id::text <> $2 AND ${LIVE} LIMIT 1`,
        [clean, shopId || ""],
    );
    if (other.rows[0]) return `This email is already used by the shop "${other.rows[0].name}".`;

    if (shopId) {
        const owner = await query(
            `SELECT LOWER(u.username) AS email FROM shops s JOIN users u ON u.id::text = s.owner_id::text
        WHERE s.id::text = $1 AND u.role = 'supplier'`,
            [shopId],
        );
        if (owner.rows[0] && owner.rows[0].email !== clean) {
            return `This shop is already linked to the vendor login ${owner.rows[0].email}.`;
        }
    }

    const user = await findUserByEmail(clean);
    if (!user) return null;
    if (user.role !== "supplier") return "This email belongs to an account that is not a vendor.";
    if (user.approved === "rejected") return "The vendor account with this email was rejected.";
    const owned = await query(
        `SELECT s.name FROM shops s WHERE s.owner_id::text = $1 AND s.id::text <> $2 AND ${LIVE} LIMIT 1`,
        [user.id, shopId || ""],
    );
    if (owned.rows[0]) return `This vendor already has the shop "${owned.rows[0].name}".`;
    return null;
}

/**
 * Give a vendor the shop that carries their email. Safe to call repeatedly.
 * A hand-over from staff also approves a still-pending account: staff adding the
 * email is the approval. A shop the vendor registered themselves is already theirs,
 * so it never self-approves. Returns the shop, or null if there is nothing to link.
 */
export async function linkVendorToShop(userId: string, email: string) {
    const shop = await findShopByVendorEmail(email);
    if (!shop) return null;
    if (shop.owner_id === userId) return shop;
    if (shop.owner_role === "supplier") return null;
    await query("UPDATE shops SET owner_id = $1 WHERE id::text = $2", [userId, shop.id]);
    await query(
        `UPDATE users SET approved = 'approved', approval_reason = NULL
      WHERE id::text = $1 AND role = 'supplier' AND approved = 'pending'`,
        [userId],
    );
    return shop;
}

/** Save the email on a shop (validate first) and link straight away if the vendor already has a login. */
export async function setShopVendorEmail(shopId: string, email: string) {
    const clean = normalizeEmail(email);
    await query("UPDATE shops SET vendor_email = $1 WHERE id::text = $2", [clean, shopId]);
    const user = await findUserByEmail(clean);
    if (user?.role === "supplier") await linkVendorToShop(user.id, clean);
}

// ---- One approval for account + shop ---------------------------------------

export async function approveShopsOfVendor(userId: string) {
    await query(
        "UPDATE shops SET approved = true, approval_reason = NULL WHERE owner_id::text = $1 AND approved IS NOT TRUE",
        [userId],
    );
}

export async function settleVendorForShop(ownerId: string, decision: "approved" | "rejected") {
    await query(
        `UPDATE users SET approved = $2, approval_reason = $3
      WHERE id::text = $1 AND role = 'supplier' AND approved = 'pending'`,
        [ownerId, decision, decision === "rejected" ? "Shop registration rejected" : null],
    );
}

// ---- Temporary passwords set by staff ---------------------------------------

export async function mustChangePassword(userId: string) {
    const r = await query("SELECT must_change_password FROM users WHERE id::text = $1", [userId]);
    return r.rows[0]?.must_change_password === true;
}

export async function markPasswordChanged(userId: string) {
    await query(
        "UPDATE users SET must_change_password = false, password_changed_at = now() WHERE id::text = $1",
        [userId],
    );
}

function registerPasswordRoutes(app: Express) {
    const staff = [authMiddleware, requireRole(...STAFF)];
    const shopEmail = async (id: string) =>
        normalizeEmail((await query("SELECT vendor_email FROM shops WHERE id::text = $1", [id])).rows[0]?.vendor_email);

    app.get("/api/shops/:id/vendor-password", ...staff, async (req, res) => {
        try {
            const email = await shopEmail(String(req.params.id));
            const r = email
                ? await query(
                    "SELECT must_change_password, password_changed_at FROM users WHERE LOWER(username) = $1 AND role = 'supplier'",
                    [email],
                )
                : { rows: [] as any[] };
            const u = r.rows[0];
            res.json({
                email,
                status: !u ? "none" : u.must_change_password ? "temporary" : "own",
                changedAt: u?.password_changed_at || null,
            });
        } catch (err) {
            console.error("[vendor-password status]", err);
            res.status(500).json({ message: "Could not read the password status" });
        }
    });

    // Creates the vendor login, or gives an existing one a new temporary password.
    app.post("/api/shops/:id/vendor-password", ...staff, async (req, res) => {
        try {
            const shopId = String(req.params.id);
            const password = String(req.body?.password ?? "");
            if (password.length < 6) return res.status(400).json({ message: "Use at least 6 characters." });
            const email = await shopEmail(shopId);
            if (!email) return res.status(400).json({ message: "Save a vendor email for this shop first." });
            const problem = await vendorEmailProblem(email, shopId);
            if (problem) return res.status(409).json({ message: problem });

            let user = await findUserByEmail(email);
            const hash = await hashPassword(password);
            if (user) {
                await query("UPDATE users SET password = $2 WHERE id::text = $1", [user.id, hash]);
            } else {
                const r = await query(
                    `INSERT INTO users (id, username, password, role, approved) VALUES ($1,$2,$3,'supplier','approved')
           RETURNING id::text AS id`,
                    [randomUUID(), email, hash],
                );
                user = r.rows[0];
            }
            await query("UPDATE users SET must_change_password = true WHERE id::text = $1", [user.id]);
            await linkVendorToShop(user.id, email);
            res.json({ status: "temporary" });
        } catch (err) {
            console.error("[vendor-password set]", err);
            res.status(500).json({ message: "Could not set the password" });
        }
    });

    // First login: swap the temporary password for the vendor's own.
    app.post("/api/auth/change-temporary-password", async (req, res) => {
        try {
            const { username, currentPassword, newPassword } = req.body || {};
            const found = await findUserByEmail(username);
            const row = found
                ? (await query("SELECT password, must_change_password FROM users WHERE id::text = $1", [found.id])).rows[0]
                : null;
            if (!row?.must_change_password || !(await comparePasswords(String(currentPassword ?? ""), row.password))) {
                return res.status(401).json({ message: "Invalid credentials" });
            }
            const next = String(newPassword ?? "");
            if (next.length < 6 || next === currentPassword) {
                return res.status(400).json({ message: "Choose a different password of at least 6 characters." });
            }
            await query("UPDATE users SET password = $2 WHERE id::text = $1", [found.id, await hashPassword(next)]);
            await markPasswordChanged(found.id);
            res.json({ message: "Password changed" });
        } catch (err) {
            console.error("[change-temporary-password]", err);
            res.status(500).json({ message: "Could not change the password" });
        }
    });
}

// ---- New shop from the signup form ------------------------------------------

export function newShopProblem(shop: any): string | null {
    const need: [string, string][] = [
        ["name", "Shop name"], ["location", "Address"], ["city", "City"], ["contactNumber", "Contact number"],
    ];
    for (const [key, label] of need) {
        if (!String(shop?.[key] ?? "").trim()) return `${label} is required.`;
    }
    if (!Array.isArray(shop.categories) || shop.categories.length === 0) {
        return "Select at least one vendor category.";
    }
    return null;
}

/** Same GST number, or same name in the same (or an unrecorded) city. */
export async function findDuplicateShop(shop: any) {
    const squash = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const name = squash(shop.name), city = squash(shop.city), gst = squash(shop.gstNo);
    const r = await query(`SELECT s.name, s.city, s.gstno FROM shops s WHERE ${LIVE}`);
    return r.rows.find((row: any) =>
        (gst.length === 15 && squash(row.gstno) === gst) ||
        (squash(row.name) === name && (!city || !squash(row.city) || squash(row.city) === city)),
    ) || null;
}

export async function insertVendorShop(ownerId: string, email: string, shop: any) {
    const text = (v: unknown) => String(v ?? "").trim() || null;
    await query(
        `INSERT INTO shops (id, name, location, phonecountrycode, contactnumber, city, state, country, pincode,
                        gstno, vendor_category, categories, new_location, terms_and_conditions,
                        owner_id, vendor_email, approved, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,false, now())`,
        [
            randomUUID(), text(shop.name), text(shop.location), text(shop.phoneCountryCode) || "+91",
            text(shop.contactNumber), text(shop.city), text(shop.state), text(shop.country) || "India",
            text(shop.pincode), text(shop.gstNo), shop.categories.join(","), JSON.stringify([]),
            text(shop.new_location), text(shop.terms_and_conditions), ownerId, normalizeEmail(email),
        ],
    );
}

// ---- Public helpers for the signup screen -----------------------------------

export async function registerVendorOnboardingRoutes(app: Express) {
    try {
        await ensureVendorEmailColumn();
        await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT false");
        await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ");
    } catch (err) {
        console.error("[vendor-onboarding] could not add shops.vendor_email", err);
    }

    registerPasswordRoutes(app);

    // Tells the signup screen whether this email already has a login or a shop waiting.
    app.post("/api/vendor-signup/lookup", async (req, res) => {
        try {
            const email = normalizeEmail(req.body?.email);
            if (!email.includes("@")) return res.json({ accountExists: false, shop: null });
            const [user, shop] = await Promise.all([findUserByEmail(email), findShopByVendorEmail(email)]);
            const claimable = shop && shop.owner_role !== "supplier";
            res.json({ accountExists: !!user, shop: claimable ? { name: shop.name, city: shop.city } : null });
        } catch (err) {
            console.error("[vendor-signup/lookup]", err);
            res.status(500).json({ message: "Could not check this email" });
        }
    });

    // Name suggestions only (name + city), so a vendor can spot an existing shop.
    app.get("/api/vendor-signup/shops", async (req, res) => {
        try {
            const q = String(req.query.q ?? "").trim().replace(/[%_\\]/g, "");
            if (q.length < 3) return res.json({ shops: [] });
            const r = await query(
                `SELECT s.name, s.city FROM shops s WHERE s.name ILIKE $1 AND ${LIVE} ORDER BY s.name LIMIT 8`,
                [`%${q}%`],
            );
            res.json({ shops: r.rows });
        } catch (err) {
            console.error("[vendor-signup/shops]", err);
            res.status(500).json({ message: "Could not search shops" });
        }
    });
}