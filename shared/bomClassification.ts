/**
 * Admin "Change Category / Subcategory" (Generate BOM) — pure helpers shared by the
 * server route and the browser dialog. No I/O, no dependencies.
 *
 * They only ever touch classification LABEL fields (category / subcategory). Quantities,
 * rates, shops, units and every other field of a BOM item are left exactly as they are.
 */

export type ClassTarget = {
    type: "product" | "material";
    /** products.id (type "product") or materials.id (type "material") */
    id: string;
};

const str = (v: any): string => (v === null || v === undefined ? "" : String(v).trim());

/** The material id a BOM line points to (engine lines use id/materialId, step11 lines use id). */
export function lineMaterialId(line: any): string {
    return str(line?.id || line?.materialId || line?.material_id);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: any): boolean => UUID_RE.test(str(v));

export function parseTd(td: any): any {
    if (typeof td === "string") {
        try { return JSON.parse(td); } catch { return {}; }
    }
    return td && typeof td === "object" ? td : {};
}

function setIfPresent(obj: any, keys: string[], value: string): boolean {
    let changed = false;
    for (const k of keys) {
        if (k in obj && obj[k] !== value) { obj[k] = value; changed = true; }
    }
    return changed;
}

/**
 * Mutates `td` (a BOM item's table_data) so that the stored COPY of the classification
 * matches the master record that was just changed.
 *  - productId   : only when td.product_id === productId
 *  - materialIds : only lines whose material id is in the set
 * Returns true when something actually changed.
 */
export function applyClassificationToTableData(
    td: any,
    scope: { productId?: string | null; materialIds?: Set<string> },
    category: string,
    subcategory: string,
): boolean {
    if (!td || typeof td !== "object") return false;
    let changed = false;

    // Product header
    if (scope.productId && str(td.product_id) === str(scope.productId)) {
        for (const k of ["category", "category_name"]) {
            if (td[k] !== category) { td[k] = category; changed = true; }
        }
        for (const k of ["subcategory", "subcategory_name"]) {
            // `subcategory` is always written (the BOM header reads it first); the other
            // spelling only if this item already carries it.
            if (k === "subcategory") { if (td[k] !== subcategory) { td[k] = subcategory; changed = true; } }
            else if (setIfPresent(td, [k], subcategory)) changed = true;
        }
    }

    // Material lines
    const ids = scope.materialIds;
    if (ids && ids.size > 0) {
        const lists: any[][] = [];
        if (Array.isArray(td.materialLines)) lists.push(td.materialLines);
        if (Array.isArray(td.step11_items)) lists.push(td.step11_items);
        let standaloneMatch = false;
        for (const list of lists) {
            for (const line of list) {
                if (!line || typeof line !== "object") continue;
                if (!ids.has(lineMaterialId(line))) continue;
                standaloneMatch = true;
                if (line.category !== category) { line.category = category; changed = true; }
                if (setIfPresent(line, ["master_category"], category)) changed = true;
                if (setIfPresent(line, ["subcategory", "subcategory_name"], subcategory)) changed = true;
                // A line that has no subcategory yet must still show the new one.
                if (!("subcategory" in line)) { line.subcategory = subcategory; changed = true; }
            }
        }
        // A standalone material item (no product) shows its own top-level category.
        if (standaloneMatch && !str(td.product_id)) {
            for (const k of ["category", "category_name"]) {
                if (td[k] !== category) { td[k] = category; changed = true; }
            }
            if (td.subcategory !== subcategory) { td.subcategory = subcategory; changed = true; }
            if (setIfPresent(td, ["subcategory_name"], subcategory)) changed = true;
        }
    }
    return changed;
}