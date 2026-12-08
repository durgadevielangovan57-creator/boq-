/**
 * A company's OWN material templates (the "Create Material" / "Created Material Templates"
 * screen on the company dashboard). Stored in their own table, always under the company's
 * organization_id, so one company never sees another company's templates and nothing here
 * touches the original `material_templates` table.
 * One small new table is created automatically the first time it is needed.
 */
import { pool } from "./db/client";

let ready: Promise<boolean> | null = null;
export function ensureOwnTemplatesTable(): Promise<boolean> {
    if (!ready) {
        ready = pool
            .query(
                `CREATE TABLE IF NOT EXISTS org_material_templates (
           id SERIAL PRIMARY KEY,
           organization_id INTEGER NOT NULL REFERENCES org_organizations(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           code TEXT NOT NULL,
           category TEXT,
           subcategory TEXT,
           vendor_category TEXT,
           tax_code_type TEXT,
           tax_code_value TEXT,
           hsn_code TEXT,
           sac_code TEXT,
           technicalspecification TEXT,
           image TEXT,
           metaltype TEXT,
           brandname TEXT,
           dimensions TEXT,
           finishtype TEXT,
           created_by INTEGER,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
            )
            .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_org_material_templates_org ON org_material_templates (organization_id)`))
            .then(() => true)
            .catch((err) => {
                console.error("[org-templates] could not create org_material_templates:", err?.message ?? err);
                ready = null;
                return false;
            });
    }
    return ready;
}

const clip = (v: unknown, max: number): string | null => {
    if (v == null) return null;
    const t = String(v).trim().slice(0, max);
    return t === "" ? null : t;
};

const COLUMNS = (withImage: boolean) =>
    `id::text AS id, name, code, category, subcategory, vendor_category, tax_code_type, tax_code_value,
   hsn_code, sac_code, technicalspecification, metaltype, brandname, dimensions, finishtype,
   created_at, updated_at${withImage ? ", image" : ""}`;

export async function listOwnTemplates(orgId: number, lite: boolean): Promise<any[]> {
    try {
        if (!(await ensureOwnTemplatesTable())) return [];
        const r = await pool.query(
            `SELECT ${COLUMNS(!lite)} FROM org_material_templates WHERE organization_id = $1 ORDER BY created_at DESC, id DESC`,
            [orgId],
        );
        return r.rows;
    } catch (err: any) {
        console.error("[org-templates] list failed:", err?.message ?? err);
        return [];
    }
}

export async function createOwnTemplate(orgId: number, userId: number, body: Record<string, any>) {
    const name = clip(body.name, 160);
    if (!name) return { ok: false as const, message: "Template name is required" };
    const code = clip(body.code, 60) ?? `${name.slice(0, 3).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
    if (!(await ensureOwnTemplatesTable())) return { ok: false as const, message: "Templates are not ready yet. Please try again." };
    const r = await pool.query(
        `INSERT INTO org_material_templates
       (organization_id, name, code, category, subcategory, vendor_category, tax_code_type, tax_code_value,
        hsn_code, sac_code, technicalspecification, image, metaltype, brandname, dimensions, finishtype, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING ${COLUMNS(true)}`,
        [
            orgId,
            name,
            code,
            clip(body.category, 120),
            clip(body.subcategory ?? body.subCategory, 120),
            clip(body.vendorCategory ?? body.vendor_category, 120),
            clip(body.taxCodeType ?? body.tax_code_type, 10),
            clip(body.taxCodeValue ?? body.tax_code_value, 40),
            clip(body.hsnCode ?? body.hsn_code, 40),
            clip(body.sacCode ?? body.sac_code, 40),
            clip(body.technicalSpecification ?? body.technicalspecification, 1000),
            typeof body.image === "string" && body.image ? body.image : null,
            clip(body.metalType ?? body.metaltype, 100),
            clip(body.brandName ?? body.brandname, 100),
            clip(body.Dimensions ?? body.dimensions, 200),
            clip(body.finishType ?? body.finishtype, 100),
            userId,
        ],
    );
    return { ok: true as const, template: r.rows[0] };
}

// request key(s) -> [column, max length]. Only keys present in the request are changed.
const UPDATABLE: [string[], string, number][] = [
    [["name"], "name", 160],
    [["code"], "code", 60],
    [["category"], "category", 120],
    [["subcategory", "subCategory"], "subcategory", 120],
    [["vendor_category", "vendorCategory"], "vendor_category", 120],
    [["hsn_code", "hsnCode"], "hsn_code", 40],
    [["sac_code", "sacCode"], "sac_code", 40],
    [["technicalSpecification", "technicalspecification"], "technicalspecification", 1000],
    [["dimensions", "Dimensions"], "dimensions", 200],
    [["finishtype", "finishType"], "finishtype", 100],
    [["metaltype", "metalType"], "metaltype", 100],
    [["brandname", "brandName"], "brandname", 100],
];

export async function updateOwnTemplate(orgId: number, id: number, body: Record<string, any>) {
    if (!(await ensureOwnTemplatesTable())) return null;
    const sets: string[] = [];
    const vals: any[] = [id, orgId];
    for (const [keys, col, max] of UPDATABLE) {
        const k = keys.find((x) => x in body);
        if (!k) continue;
        const v = clip(body[k], max);
        if ((col === "name" || col === "code") && !v) continue; // never blank out name/code
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
    }
    if ("image" in body) {
        vals.push(typeof body.image === "string" && body.image ? body.image : null);
        sets.push(`image = $${vals.length}`);
    }
    if (sets.length === 0) {
        const same = await pool.query(`SELECT ${COLUMNS(true)} FROM org_material_templates WHERE id = $1 AND organization_id = $2`, [id, orgId]);
        return same.rows[0] ?? null;
    }
    const r = await pool.query(
        `UPDATE org_material_templates SET ${sets.join(", ")}, updated_at = now()
      WHERE id = $1 AND organization_id = $2 RETURNING ${COLUMNS(true)}`,
        vals,
    );
    return r.rows[0] ?? null;
}

export async function deleteOwnTemplate(orgId: number, id: number): Promise<boolean> {
    if (!(await ensureOwnTemplatesTable())) return false;
    const r = await pool.query(`DELETE FROM org_material_templates WHERE id = $1 AND organization_id = $2`, [id, orgId]);
    return (r.rowCount ?? 0) > 0;
}

/** Name / code / category of one of the company's own templates (used when it creates a material from it). */
export async function ownTemplateDefaults(orgId: number, templateId: unknown) {
    try {
        const id = Number(templateId);
        if (!Number.isInteger(id) || id <= 0 || !(await ensureOwnTemplatesTable())) return null;
        const r = await pool.query(
            `SELECT name, code, category, subcategory FROM org_material_templates WHERE id = $1 AND organization_id = $2`,
            [id, orgId],
        );
        const row = r.rows[0];
        return row
            ? { name: row.name ?? "", code: row.code ?? "", category: row.category ?? "", subcategory: row.subcategory ?? "" }
            : null;
    } catch {
        return null;
    }
}