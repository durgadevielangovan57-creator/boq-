/**
 * Company vendor categories (Manage Vendors screens): the company's OWN categories in one NEW
 * table (org_vendor_categories, always under the company's organization_id) + the original
 * vendor categories when the super-admin assigned "vendor_categories" (shared, read-only, nothing copied).
 *   GET    /vendor-categories        -> { categories }  (own + shared; same name -> own wins)
 *   POST   /vendor-categories        -> create own (409 when the name already exists)
 *   PUT    /vendor-categories/:id    -> edit own   (shared ones: "shared, cannot be edited")
 *   DELETE /vendor-categories/:id    -> delete own (shared ones: "shared, cannot be deleted")
 */
import type { Request, Response } from "express";
import { pool } from "./db/client";
import { mergeVendorCategories } from "./org_shared";

let ready: Promise<boolean> | null = null;
function ensure(): Promise<boolean> {
    if (!ready) {
        ready = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_vendor_categories (
           id SERIAL PRIMARY KEY,
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           description TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
            )
            .then(() => pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_org_vendor_categories_name ON org_vendor_categories (organization_id, lower(name))`))
            .then(() => true)
            .catch((e) => {
                console.error("[org-vendor-categories] could not create table:", e?.message ?? e);
                ready = null;
                return false;
            });
    }
    return ready;
}

const COLS = `id::text AS id, name, description, created_at, updated_at`;

export async function handleOrgVendorCategories(c: { orgId: number; method: string; path: string; req: Request; res: Response }): Promise<boolean> {
    const mm = c.path.match(/^\/vendor-categories(?:\/([^/]+))?$/);
    if (!mm) return false;
    const { res, orgId, method: m } = c;
    const id = mm[1] ? decodeURIComponent(mm[1]) : "";
    if (!(await ensure())) {
        res.status(500).json({ message: "Vendor category storage is not ready yet. Please try again." });
        return true;
    }
    const body = c.req.body ?? {};
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 255) : "";

    if (m === "GET" && !id) {
        const own = (await pool.query(`SELECT ${COLS} FROM org_vendor_categories WHERE organization_id = $1 ORDER BY name ASC`, [orgId])).rows;
        res.json({ categories: await mergeVendorCategories(orgId, own) });
        return true;
    }
    if (m === "POST" && !id) {
        if (!name) return void res.status(400).json({ message: "Name is required" }), true;
        // a shared category with this name already exists for the company -> do not create a duplicate
        const merged = await mergeVendorCategories(orgId, []);
        if (merged.some((x: any) => String(x.name).toLowerCase() === name.toLowerCase())) return void res.status(409).json({ message: "VENDOR CATEGORY ALREADY EXISTS" }), true;
        const r = await pool.query(
            `INSERT INTO org_vendor_categories (organization_id, name, description) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING ${COLS}`,
            [orgId, name, body.description || null],
        );
        if (!r.rows[0]) res.status(409).json({ message: "VENDOR CATEGORY ALREADY EXISTS" });
        else res.status(201).json({ category: r.rows[0] });
        return true;
    }
    if ((m === "PUT" || m === "DELETE") && id) {
        if (!/^\d+$/.test(id)) {
            res.status(403).json({ message: "This vendor category is shared with your company and cannot be edited or deleted.", code: "SHARED_READ_ONLY" });
            return true;
        }
        if (m === "DELETE") {
            const r = await pool.query(`DELETE FROM org_vendor_categories WHERE id = $1 AND organization_id = $2 RETURNING id`, [Number(id), orgId]);
            if (!r.rows[0]) res.status(404).json({ message: "Vendor category not found" });
            else res.json({ message: "Vendor category deleted successfully" });
            return true;
        }
        const sets: string[] = [];
        const vals: any[] = [Number(id), orgId];
        if (name) (vals.push(name), sets.push(`name = $${vals.length}`));
        if (body.description !== undefined) (vals.push(body.description), sets.push(`description = $${vals.length}`));
        if (!sets.length) return void res.status(400).json({ message: "No fields to update" }), true;
        try {
            const r = await pool.query(`UPDATE org_vendor_categories SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING ${COLS}`, vals);
            if (!r.rows[0]) res.status(404).json({ message: "Vendor category not found" });
            else res.json({ category: r.rows[0] });
        } catch (e: any) {
            if (e?.code === "23505") res.status(409).json({ message: "Vendor category name already exists" });
            else throw e;
        }
        return true;
    }
    return false;
}