import type { Request, Response, NextFunction } from "express";
import { extractTokenFromHeader, verifyToken } from "./auth";
import { query } from "./db/client";

/**
 * =====================================================================
 * ACCESS GATE — makes the ticks of a custom role (Roles & Permissions page)
 * real on the backend.  ONE table (RULES) decides which module+action each
 * API route belongs to.
 *
 *  • User has NO custom role      -> gate does nothing (exactly as before).
 *  • admin / software_team        -> gate does nothing.
 *  • Custom-role user, route is in RULES:
 *        role has the tick        -> request flagged `__permGranted`
 *                                    (requireRole / requireRoleOrPermission
 *                                     then let it through, even if the
 *                                     login role is not in their list)
 *        role lacks the tick      -> 403 right here
 *  • Custom-role user, route NOT in RULES -> old behaviour (unchanged).
 *  • Any failure reading the config -> old behaviour (fail open to legacy).
 *
 * A route not listed below is simply untouched; add it to RULES to bring it
 * under role control.
 * =====================================================================
 */

type Action = "view" | "create" | "edit" | "delete" | "approve";
type Alt = [string, Action | "any"]; // module key + action ("any" = any tick on that key)
type Rule = { method: string; re: RegExp; alts: Alt[] };

const FULL = new Set(["admin", "software_team"]);

// ---- rule builder ----------------------------------------------------------
const RULES: Rule[] = [];
function rule(method: string, path: string, ...alts: Alt[]) {
    // ":param" -> one path segment ; "*" -> anything
    const src = "^" + path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z_]+/g, "[^/]+").replace(/\*/g, ".*") + "/?$";
    for (const m of method.split(",")) RULES.push({ method: m, re: new RegExp(src), alts });
}
const A = (m: string, a: Action | "any" = "any"): Alt => [m, a];

// ===== Shops / materials ====================================================
rule("POST", "/api/shops", A("manage_shops", "create"));
rule("PUT", "/api/shops/:id", A("manage_shops", "edit"));
rule("DELETE", "/api/shops/:id", A("manage_shops", "delete"));
rule("POST", "/api/shops/:id/approve", A("shop_approvals", "approve"));
rule("POST", "/api/shops/:id/reject", A("shop_approvals", "approve"));
rule("POST", "/api/bulk-shops", A("manage_shops", "create"), A("bulk_upload", "create"));
rule("POST", "/api/materials", A("manage_materials", "create"));
rule("PUT", "/api/materials/:id", A("manage_materials", "edit"));
rule("DELETE", "/api/materials/:id", A("manage_materials", "delete"));
rule("POST", "/api/materials/:id/approve", A("material_approvals", "approve"));
rule("POST", "/api/materials/:id/reject", A("material_approvals", "approve"));
rule("POST", "/api/bulk-materials", A("manage_materials", "create"), A("bulk_upload", "create"));
rule("POST", "/api/material-submissions", A("manage_materials", "create"), A("material_approvals", "create"));
rule("POST", "/api/material-submissions/:id/approve", A("material_approvals", "approve"));
rule("POST", "/api/material-submissions/:id/reject", A("material_approvals", "approve"));
rule("POST", "/api/vendor-quote-approvals/items/:id/approve", A("material_approvals", "approve"));
rule("POST", "/api/vendor-quote-approvals/items/:id/reject", A("material_approvals", "approve"));
rule("POST", "/api/vendor-quote-approvals/:id/approve-all", A("material_approvals", "approve"));
rule("POST", "/api/vendor-quote-approvals/:id/reject-all", A("material_approvals", "approve"));
rule("POST", "/api/quote-material-approvals/check-match", A("form_builder", "view"), A("manage_materials", "create"), A("material_approvals", "create"));
rule("POST", "/api/quote-material-approvals/submit", A("form_builder", "edit"), A("manage_materials", "create"), A("material_approvals", "create"));
rule("POST", "/api/admin/duplicates/materials/cleanup", A("manage_materials", "delete"));
rule("POST", "/api/vendor-categories", A("create_vendor_category", "create"));
rule("PUT", "/api/vendor-categories/:id", A("create_vendor_category", "edit"));
rule("DELETE", "/api/vendor-categories/:id", A("create_vendor_category", "delete"));
rule("POST", "/api/material-templates", A("create_item", "create"));
rule("PUT", "/api/material-templates/:id", A("create_item", "edit"));
rule("DELETE", "/api/material-templates/:id", A("create_item", "delete"));
rule("POST", "/api/material-prices/:id/confirm", A("manage_materials", "edit"), A("material_approvals", "approve"));

// ===== Categories / products ================================================
rule("POST", "/api/categories", A("create_product_category_add"), A("manage_categories", "create"), A("create_product", "create"));
rule("PUT", "/api/categories/:name", A("create_product_category_edit"), A("manage_categories", "edit"), A("create_product", "edit"));
rule("DELETE", "/api/categories/:name", A("create_product_category_delete"), A("manage_categories", "delete"), A("create_product", "delete"));
rule("POST", "/api/subcategories", A("create_product_subcategory_add"), A("manage_categories", "create"), A("create_product", "create"));
rule("PUT", "/api/subcategories/:id", A("create_product_subcategory_edit"), A("manage_categories", "edit"), A("create_product", "edit"));
rule("POST", "/api/subcategories/:id/reassign", A("create_product_subcategory_edit"), A("manage_categories", "edit"));
rule("DELETE", "/api/subcategories/:id", A("create_product_subcategory_delete"), A("manage_categories", "delete"), A("create_product", "delete"));
rule("POST", "/api/products", A("create_product_product_add"), A("create_product", "create"), A("manage_product", "create"));
rule("PUT", "/api/products/:id", A("create_product_product_edit"), A("create_product", "edit"), A("manage_product", "edit"));
rule("DELETE", "/api/products/:id", A("create_product_product_delete"), A("create_product", "delete"), A("manage_product", "delete"));
rule("POST", "/api/product-approvals/:id/approve", A("manage_product_approval"), A("product_approvals", "approve"));
rule("POST", "/api/product-approvals/:id/reject", A("manage_product_approval"), A("product_approvals", "approve"));
rule("POST", "/api/product-approvals/:id/approve-edit", A("manage_product_approval"), A("product_approvals", "approve"));
rule("POST", "/api/product-approvals/:id/reject-edit", A("manage_product_approval"), A("product_approvals", "approve"));
rule("DELETE", "/api/product-approvals/:id", A("product_approvals", "delete"));
rule("POST", "/api/product-approvals/bulk-delete", A("product_approvals", "delete"));

// ===== Projects / BOQ / BOM =================================================
rule("POST", "/api/boq-projects", A("create_project", "create"));
rule("PUT", "/api/boq-projects/:id", A("create_project", "edit"));
rule("DELETE", "/api/boq-projects/:id", A("create_project", "delete"));
rule("POST", "/api/boq-versions", A("generate_bom", "create"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("PUT", "/api/boq-versions/:id", A("generate_bom", "edit"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-versions/:id/save-edits", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-versions/:id/sync-from-bom", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("PUT", "/api/boq-versions/:id/sync-project-value", A("generate_bom", "edit"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-versions/:id/category-order", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-versions/:id/template-snapshot", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
// "Finalize directly" level = Approve tick on Finalize BOQ. Create/Edit only = needs approval first.
rule("POST", "/api/boq-versions/:id/make-final", A("finalize_boq", "approve"));
rule("DELETE", "/api/boq-versions/:id", A("generate_bom", "delete"), A("finalize_boq", "delete"));
rule("POST", "/api/boq-items", A("generate_bom", "create"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-items/batch", A("generate_bom", "create"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-items/refresh", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("POST", "/api/boq-items/reorder", A("generate_bom", "edit"), A("finalize_boq", "create"), A("finalize_boq", "edit"));
rule("PUT", "/api/boq-items/:id", A("generate_bom", "edit"), A("finalize_boq", "edit"));
rule("DELETE", "/api/boq-items/:id", A("generate_bom", "delete"), A("finalize_boq", "delete"));
rule("POST", "/api/boq-templates", A("generate_bom", "create"));
rule("DELETE", "/api/boq-templates/:id", A("generate_bom", "delete"));
rule("POST", "/api/bom-templates", A("generate_bom", "create"));
rule("DELETE", "/api/bom-templates/:id", A("generate_bom", "delete"));
rule("POST", "/api/bom-approvals/:id/approve", A("bom_approvals", "approve"));
rule("POST", "/api/bom-approvals/:id/reject", A("bom_approvals", "approve"));
rule("POST", "/api/bom-approvals/:id/approve-edit", A("bom_approvals", "approve"));
rule("POST", "/api/bom-approvals/:id/reject-edit", A("bom_approvals", "approve"));
rule("POST", "/api/bom-approvals/:id/clear", A("bom_approvals", "delete"));
rule("POST", "/api/bom-approvals/bulk-clear", A("bom_approvals", "delete"));
rule("POST", "/api/purchase-team-bom-approvals/:id/approve", A("bom_approvals", "approve"));
rule("POST", "/api/purchase-team-bom-approvals/:id/reject", A("bom_approvals", "approve"));
rule("POST", "/api/bom-rate-changes/:id/approve", A("bom_approvals", "approve"));
rule("POST", "/api/bom-rate-changes/:id/reject", A("bom_approvals", "approve"));
rule("POST", "/api/boq-manual-item-requests/:id/approve", A("bom_approvals", "approve"));
rule("POST", "/api/boq-manual-item-requests/:id/reject", A("bom_approvals", "approve"));

// ----- READ routes (GET): grant-only. A custom role with the View tick is let past the old
// role list; a user without the tick is NEVER blocked here (reads behave as before).
rule("GET", "/api/bom-approvals", A("bom_approvals", "view"));

// ===== Purchase orders / delivery / PO requests =============================
rule("POST", "/api/purchase-orders/generate", A("generate_po", "create"));
rule("POST", "/api/purchase-orders/:id/revise", A("purchase_orders", "edit"));
rule("POST", "/api/purchase-orders/:id/balance", A("purchase_orders", "create"));
rule("PATCH", "/api/purchase-orders/:id/status", A("purchase_orders", "edit"));
rule("POST", "/api/purchase-orders/:id/rate-reductions", A("purchase_orders", "edit"));
rule("POST", "/api/purchase-orders/rate-reductions/:id/approve", A("po_approvals", "approve"));
rule("POST", "/api/purchase-orders/:id/move-to-delivery-tracker", A("delivery_tracker", "create"), A("purchase_orders", "edit"));
rule("POST", "/api/purchase-orders/:id/approve", A("po_approvals", "approve"));
rule("DELETE", "/api/purchase-orders/:id", A("purchase_orders", "delete"));
rule("POST", "/api/purchase-orders/merge-items", A("purchase_orders", "edit"));
rule("POST", "/api/purchase-orders/merge-items/preview", A("purchase_orders", "edit"));
rule("POST", "/api/manual-purchase-orders", A("purchase_orders", "create"));
rule("PUT", "/api/manual-purchase-orders/:id", A("purchase_orders", "edit"));
rule("PATCH", "/api/delivery-tracker/purchase-orders/:id", A("delivery_tracker", "edit"));
rule("PATCH", "/api/delivery-tracker/materials/:id", A("delivery_tracker", "edit"));
rule("POST", "/api/po-requests", A("raise_po_request", "create"));
rule("PUT", "/api/po-requests/:id/items", A("pending_approvals", "edit"));
rule("PATCH", "/api/po-requests/:id/status", A("pending_approvals", "approve"));
rule("POST", "/api/po-requests/:id/generate-po", A("pending_approvals", "approve"), A("approved_requests", "edit"));

// ===== Zoho / invoices ======================================================
rule("POST", "/api/zoho-books/purchase-orders/:id/sync", A("purchase_orders", "edit"), A("invoices", "create"));
rule("POST", "/api/zoho-books/purchase-orders/:id/sync-new-items", A("purchase_orders", "edit"), A("invoices", "create"));
rule("POST", "/api/zoho-books/purchase-orders/:id/map-vendor", A("purchase_orders", "edit"));
rule("POST", "/api/zoho-books/purchase-orders/:id/map-material", A("purchase_orders", "edit"));
rule("POST", "/api/zoho-books/purchase-orders/:id/create-material", A("purchase_orders", "edit"));
rule("POST", "/api/zoho-books/invoice-customers", A("invoices", "create"));
rule("POST", "/api/zoho-books/invoices", A("invoices", "create"));
rule("PUT", "/api/zoho-books/invoices/:id", A("invoices", "edit"));
rule("DELETE", "/api/zoho-books/invoices/:id", A("invoices", "delete"));
rule("POST", "/api/zoho-books/invoices/:id/draft", A("invoices", "edit"));
rule("POST", "/api/zoho-books/invoices/:id/reminder", A("invoices", "edit"));
rule("POST", "/api/zoho-books/invoices/:id/send", A("invoices", "edit"));
rule("POST", "/api/zoho-books/invoices/:id/void", A("invoices", "delete"));
rule("POST", "/api/zoho-books/invoices/:id/payments", A("invoices", "edit"));
rule("POST", "/api/zoho-books/invoice-drafts", A("invoices", "create"));
rule("PUT", "/api/zoho-books/invoice-drafts/:id", A("invoices", "edit"));
rule("DELETE", "/api/zoho-books/invoice-drafts/:id", A("invoices", "delete"));
rule("POST", "/api/zoho-books/invoice-drafts/:id/push", A("invoices", "create"));

// ===== Form builder / quotes ================================================
rule("POST", "/api/fb/templates", A("form_builder", "create"));
rule("PUT", "/api/fb/templates/:id", A("form_builder", "edit"));
rule("DELETE", "/api/fb/templates/:id", A("form_builder", "delete"));
rule("POST", "/api/fb/templates/:id/duplicate", A("form_builder", "create"));
rule("POST", "/api/fb/tenders/:id/forms", A("form_builder", "create"));
rule("POST", "/api/fb/tenders/:id/open-link", A("form_builder", "edit"));
rule("PUT", "/api/fb/tender-links/:id", A("form_builder", "edit"));
rule("DELETE", "/api/fb/tender-links/:id", A("form_builder", "delete"));
rule("POST", "/api/fb/quotes", A("form_builder", "create"));
rule("POST", "/api/fb/quotes/from-bom", A("form_builder", "create"));
rule("POST", "/api/fb/quotes/:id/clone", A("form_builder", "create"));
rule("PUT", "/api/fb/quotes/:id", A("form_builder", "edit"));
rule("DELETE", "/api/fb/quotes/:id", A("form_builder", "delete"));
rule("POST", "/api/fb/quotes/:id/send", A("form_builder", "edit"));
rule("POST", "/api/fb/quotes/:id/open-link", A("form_builder", "edit"));

// Quotes page reads (grant-only, like the other GET rules)
rule("GET", "/api/fb/quotes", A("form_builder", "view"));
rule("GET", "/api/fb/quotes/:id", A("form_builder", "view"));
rule("GET", "/api/fb/quotes/:id/history", A("form_builder", "view"));
rule("GET", "/api/fb/quotes/:id/comparison", A("form_builder", "view"));
rule("GET", "/api/fb/projects", A("form_builder", "view"));
rule("GET", "/api/fb/projects/:id/bom-shops", A("form_builder", "view"));
rule("GET", "/api/fb/projects/:id/bom-materials", A("form_builder", "view"));
rule("GET", "/api/fb/vendors", A("form_builder", "view"));

// ===== Misc =================================================================
rule("POST", "/api/alerts", A("alerts", "create"));
rule("DELETE", "/api/alerts", A("alerts", "delete"));
rule("DELETE", "/api/alerts/:id", A("alerts", "delete"));
rule("POST", "/api/suppliers/:id/approve", A("supplier_approvals", "approve"));
rule("POST", "/api/suppliers/:id/reject", A("supplier_approvals", "approve"));
rule("POST", "/api/admin/suppliers/:id/approve", A("supplier_approvals", "approve"));
rule("POST", "/api/admin/suppliers/:id/reject", A("supplier_approvals", "approve"));

// ===== Product configs (Create / Manage Product) ============================
const PROD_ANY: Alt[] = [A("manage_product_work"), A("manage_product", "any"), A("create_product_product_add"), A("create_product", "any"), A("manage_product_edit_locked")];
rule("POST", "/api/product-approvals", ...PROD_ANY);
rule("PUT", "/api/product-approvals/:id", ...PROD_ANY);
rule("POST", "/api/product-approvals/save-approved-edit", A("manage_product_edit_locked"), A("manage_product", "edit"));
rule("POST", "/api/product-approvals/:id/request-edit", ...PROD_ANY);
rule("POST", "/api/product-approvals/request-edit", ...PROD_ANY);
rule("POST", "/api/step11-products", ...PROD_ANY);
rule("POST", "/api/product-step3-config", ...PROD_ANY);
rule("PUT", "/api/step11-products/config/:id", ...PROD_ANY);
rule("DELETE", "/api/step11-products/config/:id", A("create_product_product_delete"), A("manage_product", "delete"), A("create_product", "delete"), A("manage_product_edit_locked"));

// ===== BOQ extras ===========================================================
rule("POST", "/api/boq-manual-item-requests", A("generate_bom", "create"));
rule("POST", "/api/bom-rate-changes", A("generate_bom", "edit"));

// ===== Sketch a plan ========================================================
rule("POST", "/api/sketch-plans", A("sketch_plan", "create"));
rule("POST", "/api/sketch-plans/:id/new-version", A("sketch_plan", "create"));
rule("POST", "/api/sketch-plans/:id/clone", A("sketch_plan", "create"));
rule("PUT", "/api/sketch-plans/:id", A("sketch_plan", "edit"));
rule("DELETE", "/api/sketch-plans/:id", A("sketch_plan", "delete"));
rule("POST", "/api/sketch-templates", A("sketch_plan", "create"));
rule("DELETE", "/api/sketch-templates/:id", A("sketch_plan", "delete"));
rule("POST", "/api/sketch-plans/:id/load-to-boq", A("sketch_plan", "edit"), A("generate_bom", "create"));

// ---- permission lookup -----------------------------------------------------
let cache: { at: number; value: any } | null = null;
const TTL_MS = 5000;
export function clearAccessCfgCache() { cache = null; }

async function loadCfg(): Promise<any> {
    if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
    const r = await query(`SELECT value FROM global_settings WHERE id = 'access_roles_config'`);
    let v: any = r.rows[0]?.value;
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = null; } }
    cache = { at: Date.now(), value: v || { roles: [], assignments: {} } };
    return cache.value;
}

// ---- per-user Edit/Delete ticks (Manage User Access dialog) ----------------------
const PER_USER_MARKER = "action_perms_v1";
/** Returns the per-user keys guarding this rule, or null if the rule is not fully covered by them. */
function perUserKeys(alts: Alt[]): string[] | null {
    const out: string[] = [];
    for (const [mod, act] of alts) {
        if ((mod === "manage_shops" || mod === "manage_materials") && (act === "edit" || act === "delete")) out.push(`${mod}_${act}`);
        else return null; // any other alternative (create/approve/...) -> not restricted here
    }
    return out.length ? out : null;
}

export function altGranted(perms: Record<string, any> | undefined, alts: Alt[]): boolean {
    if (!perms) return false;
    return alts.some(([mod, act]) => {
        const p = perms[mod];
        if (!p) return false;
        return act === "any" ? Object.values(p).some(Boolean) : !!p[act];
    });
}

export function findRule(method: string, path: string): Rule | undefined {
    return RULES.find((r) => r.method === method && r.re.test(path));
}

export async function accessGate(req: Request, res: Response, next: NextFunction) {
    try {
        if (req.method === "OPTIONS" || req.method === "HEAD") return next();
        const readOnly = req.method === "GET"; // GET rules only GRANT; they never block
        const path = (req.originalUrl || req.url).split("?")[0];
        const rule = findRule(req.method, path);
        if (!rule) return next();

        const authHeader = (req.headers.authorization as string | undefined);
        let token = extractTokenFromHeader(authHeader);
        if (!token && req.query?.token) token = String(req.query.token);
        if (!token) return next(); // the route's own auth answers 401
        const user = verifyToken(token);
        if (!user) return next();
        if (FULL.has(user.role)) return next();

        const cfg = await loadCfg();
        const a = cfg.assignments?.[String(user.id)];
        const role = a ? (cfg.roles || []).find((x: any) => x.id === a.roleId) : undefined;
        if (!role) {
            // No custom role. Per-user Edit/Delete ticks (Manage User Access dialog) apply only to
            // users saved from that dialog (marker row present) and only to shop/material edit/delete.
            const keys = perUserKeys(rule.alts);
            if (keys) {
                const r = await query(
                    `SELECT module_name FROM user_sidebar_permissions WHERE user_id = $1 AND module_name = ANY($2::text[])`,
                    [String(user.id), [PER_USER_MARKER, ...keys]],
                );
                const have = new Set<string>(r.rows.map((x: any) => x.module_name));
                if (have.has(PER_USER_MARKER) && !keys.some((k) => have.has(k))) {
                    return res.status(403).json({ message: "Forbidden: Insufficient permissions" });
                }
            }
            return next(); // otherwise unchanged
        }

        if (altGranted(role.permissions, rule.alts)) {
            (req as any).__permGranted = true;
            return next();
        }
        if (readOnly) return next(); // reads are never blocked by the gate
        return res.status(403).json({ message: "Forbidden: Insufficient permissions" });
    } catch (e) {
        console.error("[accessGate] failed, using legacy behaviour:", e);
        return next();
    }
}