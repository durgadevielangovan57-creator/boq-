/**
 * Removes ONE company project copy together with the data that belongs to that copy, all under
 * the company's own organization_id and only in org_* tables:
 *   org_boq_items, org_boq_versions (+ org_boq_history, org_boq_price_audit of those versions),
 *   DRAFT purchase orders (+ items), the org_project_transfers record, and the org_projects row.
 * Submitted / approved purchase orders are KEPT (money documents are never deleted by this).
 * Original tables (boq_projects, boq_versions, boq_items, purchase_orders ...) are never touched.
 * Tables that were never created are skipped, so nothing fails for a company that has no BOM/PO yet.
 */
import { pool } from "./db/client";

export type RemoveResult = { projectRemoved: boolean; versions: number; items: number; draftPos: number; keptPos: number };

async function exists(client: any, table: string): Promise<boolean> {
    return (await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])).rows[0]?.ok === true;
}

export async function removeCompanyProject(orgId: number, orgProjectId: number): Promise<RemoveResult> {
    const client = await pool.connect();
    const out: RemoveResult = { projectRemoved: false, versions: 0, items: 0, draftPos: 0, keptPos: 0 };
    const pid = String(orgProjectId);
    try {
        await client.query("BEGIN");
        const own = await client.query(`SELECT id FROM org_projects WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [orgProjectId, orgId]);
        if (!own.rows[0]) {
            await client.query("ROLLBACK");
            return out;
        }
        if (await exists(client, "org_boq_versions")) {
            const vids = (await client.query(`SELECT id FROM org_boq_versions WHERE organization_id = $1 AND project_id = $2`, [orgId, pid])).rows.map((r: any) => r.id);
            out.versions = vids.length;
            if (await exists(client, "org_boq_items")) out.items = (await client.query(`DELETE FROM org_boq_items WHERE organization_id = $1 AND project_id = $2`, [orgId, pid])).rowCount ?? 0;
            if (vids.length) {
                if (await exists(client, "org_boq_history")) await client.query(`DELETE FROM org_boq_history WHERE organization_id = $1 AND version_id = ANY($2::text[])`, [orgId, vids]);
                if (await exists(client, "org_boq_price_audit")) await client.query(`DELETE FROM org_boq_price_audit WHERE organization_id = $1 AND boq_version_id = ANY($2::text[])`, [orgId, vids]);
            }
            await client.query(`DELETE FROM org_boq_versions WHERE organization_id = $1 AND project_id = $2`, [orgId, pid]);
        }
        if (await exists(client, "org_purchase_orders")) {
            const drafts = (await client.query(`SELECT id FROM org_purchase_orders WHERE organization_id = $1 AND project_id = $2 AND status = 'draft'`, [orgId, pid])).rows.map((r: any) => r.id);
            if (drafts.length) {
                await client.query(`DELETE FROM org_purchase_order_items WHERE organization_id = $1 AND po_id = ANY($2::text[])`, [orgId, drafts]);
                await client.query(`DELETE FROM org_purchase_orders WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, drafts]);
            }
            out.draftPos = drafts.length;
            out.keptPos = Number((await client.query(`SELECT COUNT(*)::int AS n FROM org_purchase_orders WHERE organization_id = $1 AND project_id = $2`, [orgId, pid])).rows[0].n);
        }
        if (await exists(client, "org_project_transfers")) await client.query(`DELETE FROM org_project_transfers WHERE organization_id = $1 AND org_project_id = $2`, [orgId, orgProjectId]);
        await client.query(`DELETE FROM org_projects WHERE id = $1 AND organization_id = $2`, [orgProjectId, orgId]);
        await client.query("COMMIT");
        out.projectRemoved = true;
        return out;
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
    } finally {
        client.release();
    }
}