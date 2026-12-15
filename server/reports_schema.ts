import { query } from "./db/client";

/**
 * The Reports API (server/reports_routes.ts) selects three columns that no
 * CREATE/ALTER statement in this codebase ever creates:
 *   boq_projects.project_sqft, boq_projects.sales_person_name, purchase_orders.approved_by
 * On a database that lacks them, the "Budget vs Actual", "Projects Portfolio" and "PO Register"
 * reports fail with "column ... does not exist". These idempotent, NULLABLE additions (same
 * ADD COLUMN IF NOT EXISTS pattern as server/storage.ts) are a no-op where the columns already
 * exist and never change or backfill any existing data.
 */
export async function ensureReportsSchema(): Promise<void> {
    const stmts = [
        `ALTER TABLE boq_projects ADD COLUMN IF NOT EXISTS project_sqft NUMERIC`,
        `ALTER TABLE boq_projects ADD COLUMN IF NOT EXISTS sales_person_name TEXT`,
        `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_by VARCHAR(255)`,
    ];
    for (const sql of stmts) {
        try {
            await query(sql);
        } catch (err: any) {
            console.warn("[reports] schema check skipped:", sql, "-", err?.message || err);
        }
    }
}