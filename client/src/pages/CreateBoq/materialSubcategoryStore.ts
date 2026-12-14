// Read-only lookup of a material's master Category and Subcategory by material id.
// Used only to DISPLAY badges next to an item. Nothing is saved or changed.
// It loads the materials list itself (once, shared by every row) and can also be
// fed by the page via publishMaterialSubcategories (no extra request then).
import { useEffect, useState } from "react";
import apiFetch from "@/lib/api";

type Info = { category: string; subcategory: string };
let infoById: Record<string, Info> = {};
let loaded = false;
let loading = false;
const listeners = new Set<() => void>();

const clean = (v: any) => (v && String(v).trim() ? String(v).trim() : "");

export function publishMaterialSubcategories(materialsById: Record<string, any>) {
    const next: Record<string, Info> = {};
    Object.keys(materialsById || {}).forEach((id) => {
        const m = materialsById[id];
        if (!m) return;
        next[id] = { category: clean(m.category), subcategory: clean(m.subcategory || m.subcategory_name) };
    });
    infoById = next;
    loaded = true;
    listeners.forEach((l) => l());
}

async function ensureLoaded() {
    if (loaded || loading) return;
    loading = true;
    try {
        const res = await apiFetch("/api/materials");
        if (res && res.ok) {
            const data = await res.json();
            const byId: Record<string, any> = {};
            (data.materials || []).forEach((m: any) => { byId[m.id] = m; });
            publishMaterialSubcategories(byId);
        }
    } catch (e) {
        console.warn("Could not load material categories", e);
    } finally {
        loading = false;
    }
}

export function useMaterialClassification(item: any): Info {
    const [, force] = useState(0);
    useEffect(() => {
        const l = () => force((n) => n + 1);
        listeners.add(l);
        ensureLoaded();
        return () => { listeners.delete(l); };
    }, []);
    const found = (item && ((item.materialId && infoById[item.materialId]) || (item.id && infoById[item.id]))) || null;
    return {
        category: clean(item && item.master_category) || (found ? found.category : ""),
        subcategory: clean(item && (item.subcategory || item.subcategory_name)) || (found ? found.subcategory : ""),
    };
}

// ---- Product level (same idea, for the product header) ----
let productInfoById: Record<string, Info> = {};
let productsLoaded = false;
let productsLoading = false;
const productListeners = new Set<() => void>();

async function ensureProductsLoaded() {
    if (productsLoaded || productsLoading) return;
    productsLoading = true;
    try {
        const res = await apiFetch("/api/products");
        if (res && res.ok) {
            const data = await res.json();
            const next: Record<string, Info> = {};
            (data.products || []).forEach((p: any) => {
                next[p.id] = {
                    category: clean(p.category_name || p.category),
                    subcategory: clean(p.subcategory_name || p.subcategory),
                };
            });
            productInfoById = next;
            productsLoaded = true;
            productListeners.forEach((l) => l());
        }
    } catch (e) {
        console.warn("Could not load product categories", e);
    } finally {
        productsLoading = false;
    }
}

export function useProductClassification(tableData: any): Info {
    const [, force] = useState(0);
    useEffect(() => {
        const l = () => force((n) => n + 1);
        productListeners.add(l);
        ensureProductsLoaded();
        return () => { productListeners.delete(l); };
    }, []);
    const found = tableData && tableData.product_id ? productInfoById[tableData.product_id] : null;
    return {
        category: found ? found.category : "",
        subcategory: clean(tableData && (tableData.subcategory_name || tableData.subcategory)) || (found ? found.subcategory : ""),
    };
}
// ---- Admin "Change Category / Subcategory" (additive) ----
// Updates the in-memory lookups above after an admin saved new values, so the badges on the
// open BOM change immediately without re-downloading the full materials / products lists.
// Only used by the admin dialog; nothing else calls it.
export function patchClassification(
    materialIds: string[],
    productIds: string[],
    category: string,
    subcategory: string,
) {
    const info: Info = { category: clean(category), subcategory: clean(subcategory) };
    if (materialIds.length) {
        const next = { ...infoById };
        materialIds.forEach((id) => { next[id] = { ...info }; });
        infoById = next;
        listeners.forEach((l) => l());
    }
    if (productIds.length) {
        const next = { ...productInfoById };
        productIds.forEach((id) => { next[id] = { ...info }; });
        productInfoById = next;
        productListeners.forEach((l) => l());
    }
}