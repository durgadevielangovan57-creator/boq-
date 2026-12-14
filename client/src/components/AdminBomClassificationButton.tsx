import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Search, Shapes, Pencil, CheckCircle2, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import apiFetch, { getJSON } from "@/lib/api";
import { patchClassification } from "@/pages/CreateBoq/materialSubcategoryStore";
import {
    applyClassificationToTableData,
    isUuid,
    lineMaterialId,
    parseTd,
} from "../../../shared/bomClassification";

/**
 * NEW, ADMIN-ONLY feature for Generate BOM: change the Category / Subcategory of existing
 * products and materials, one at a time or in bulk.
 *
 * Performance: this file renders only a small button until the dialog is opened. Nothing is
 * computed or fetched while it is closed (the lists, master category data and current values
 * are all loaded on open). It never touches the existing BOM state except, after a successful
 * save, to mirror the saved classification labels into the affected rows.
 *
 * The server (POST /api/admin/bom-classification/apply) is the real gate: it requires the
 * Admin role and validates everything again.
 */

type Boq = { id: string; table_data?: any };
type Info = { category: string; subcategory: string };

interface ProductRow { id: string; name: string; boqItemIds: string[]; snap: Info }
interface MaterialRow { id: string; name: string; boqItemIds: string[]; usedIn: string[]; snap: Info }

const clean = (v: any) => (v === null || v === undefined ? "" : String(v).trim());

function buildRows(boqItems: Boq[]) {
    const products = new Map<string, ProductRow>();
    const materials = new Map<string, MaterialRow>();
    let unlinked = 0;
    for (const bi of boqItems) {
        const td = parseTd(bi.table_data);
        const pid = clean(td.product_id).toLowerCase();
        const productName = clean(td.product_name || td.item || td.name) || "Unnamed";
        if (isUuid(pid)) {
            const row = products.get(pid) || {
                id: pid, name: productName, boqItemIds: [],
                snap: { category: clean(td.category_name || td.category), subcategory: clean(td.subcategory_name || td.subcategory) },
            };
            row.boqItemIds.push(bi.id);
            products.set(pid, row);
        }
        const lines: any[] = [
            ...(Array.isArray(td.materialLines) ? td.materialLines : []),
            ...(Array.isArray(td.step11_items) ? td.step11_items : []),
        ];
        for (const line of lines) {
            const mid = lineMaterialId(line).toLowerCase();
            if (!isUuid(mid)) { unlinked++; continue; }
            const row = materials.get(mid) || {
                id: mid,
                name: clean(line.materialName || line.name || line.title) || "Material",
                boqItemIds: [], usedIn: [],
                snap: { category: clean(line.category), subcategory: clean(line.subcategory || line.subcategory_name) },
            };
            if (!row.boqItemIds.includes(bi.id)) row.boqItemIds.push(bi.id);
            if (!row.usedIn.includes(productName)) row.usedIn.push(productName);
            materials.set(mid, row);
        }
    }
    return {
        products: Array.from(products.values()).sort((a, b) => a.name.localeCompare(b.name)),
        materials: Array.from(materials.values()).sort((a, b) => a.name.localeCompare(b.name)),
        unlinked,
    };
}

function ClassificationDialog({
    open, onOpenChange, boqItems, onItemsPatched,
}: {
    open: boolean;
    onOpenChange: (o: boolean) => void;
    boqItems: Boq[];
    onItemsPatched: (updater: (items: any[]) => any[]) => void;
}) {
    const { toast } = useToast();
    const { products, materials, unlinked } = useMemo(() => buildRows(boqItems), [boqItems]);

    const [tab, setTab] = useState<"products" | "materials">("products");
    const [search, setSearch] = useState("");
    const [selected, setSelected] = useState<Set<string>>(new Set()); // "p:<id>" / "m:<id>"
    const [category, setCategory] = useState("");
    const [subcategory, setSubcategory] = useState("");
    const [confirming, setConfirming] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [lastResult, setLastResult] = useState("");

    const [categories, setCategories] = useState<string[]>([]);
    const [subsByCat, setSubsByCat] = useState<Record<string, string[]>>({});
    const [masterLoading, setMasterLoading] = useState(false);
    const [current, setCurrent] = useState<Record<string, Info>>({}); // key -> saved master values

    const loadCurrent = useCallback(async () => {
        try {
            const res = await apiFetch("/api/admin/bom-classification/current", {
                method: "POST",
                body: JSON.stringify({ productIds: products.map((p) => p.id), materialIds: materials.map((m) => m.id) }),
            });
            if (!res.ok) return;
            const data = await res.json();
            const next: Record<string, Info> = {};
            (data.products || []).forEach((r: any) => { next[`p:${String(r.id).toLowerCase()}`] = { category: clean(r.category), subcategory: clean(r.subcategory) }; });
            (data.materials || []).forEach((r: any) => { next[`m:${String(r.id).toLowerCase()}`] = { category: clean(r.category), subcategory: clean(r.subcategory) }; });
            setCurrent(next);
        } catch { /* falls back to the values stored in the BOM */ }
    }, [products, materials]);

    // Everything below loads only when the dialog is opened.
    useEffect(() => {
        if (!open) return;
        setError(""); setLastResult(""); setConfirming(false);
        let cancelled = false;
        (async () => {
            setMasterLoading(true);
            try {
                const [c, s]: any[] = await Promise.all([getJSON("/api/categories"), getJSON("/api/subcategories-admin")]);
                if (cancelled) return;
                const cats: string[] = (c?.categories || []).map((x: any) => clean(x)).filter(Boolean).sort((a: string, b: string) => a.localeCompare(b));
                const map: Record<string, string[]> = {};
                (s?.subcategories || []).forEach((r: any) => {
                    const cat = clean(r.category); const name = clean(r.name);
                    if (!cat || !name) return;
                    (map[cat] = map[cat] || []).push(name);
                });
                Object.values(map).forEach((arr) => arr.sort((a, b) => a.localeCompare(b)));
                setCategories(cats); setSubsByCat(map);
            } catch {
                if (!cancelled) setError("Could not load the category list. Please close and reopen this window.");
            } finally {
                if (!cancelled) setMasterLoading(false);
            }
        })();
        loadCurrent();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const rows = tab === "products" ? products : materials;
    const q = search.trim().toLowerCase();
    const shown = useMemo(
        () => (q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows),
        [rows, q],
    );
    const keyOf = (id: string) => `${tab === "products" ? "p" : "m"}:${id}`;
    const infoOf = (key: string, snap: Info): Info => current[key] || snap;

    const selectedCount = selected.size;
    const allShownSelected = shown.length > 0 && shown.every((r) => selected.has(keyOf(r.id)));
    const toggle = (key: string) => setSelected((prev) => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
    const toggleAllShown = () => setSelected((prev) => {
        const n = new Set(prev);
        if (allShownSelected) shown.forEach((r) => n.delete(keyOf(r.id)));
        else shown.forEach((r) => n.add(keyOf(r.id)));
        return n;
    });
    const editOnly = (key: string) => { setSelected(new Set([key])); setConfirming(false); setError(""); setLastResult(""); };

    const subOptions = category ? subsByCat[category] || [] : [];
    const canApply = selectedCount > 0 && !!category && !!subcategory && !saving && !masterLoading;

    const apply = async () => {
        setSaving(true); setError("");
        try {
            const productMap = new Map(products.map((p) => [`p:${p.id}`, p]));
            const materialMap = new Map(materials.map((m) => [`m:${m.id}`, m]));
            const targets: { type: "product" | "material"; id: string; boqItemIds: string[] }[] = [];
            selected.forEach((k) => {
                const p = productMap.get(k); const m = materialMap.get(k);
                if (p) targets.push({ type: "product", id: p.id, boqItemIds: p.boqItemIds });
                else if (m) targets.push({ type: "material", id: m.id, boqItemIds: m.boqItemIds });
            });
            const res = await apiFetch("/api/admin/bom-classification/apply", {
                method: "POST",
                body: JSON.stringify({ category, subcategory, targets }),
            });
            let data: any = {};
            try { data = await res.json(); } catch { /* ignore */ }
            if (!res.ok || !data?.success) {
                const msg = res.status === 403 ? "Only an Admin can change categories." : (data?.message || "Update failed. No changes were saved.");
                setError(msg);
                toast({ title: "Category update failed", description: msg, variant: "destructive" });
                return;
            }

            const savedCat: string = data.category; const savedSub: string = data.subcategory;
            const okProducts = new Set<string>((data.foundProductIds || []).map((x: string) => x.toLowerCase()));
            const okMaterials = new Set<string>((data.foundMaterialIds || []).map((x: string) => x.toLowerCase()));

            // 1) Mirror the saved labels into the open BOM rows (same rule the server applied).
            const refs = new Map<string, { productIds: Set<string>; materialIds: Set<string> }>();
            targets.forEach((t) => {
                if (!(t.type === "product" ? okProducts : okMaterials).has(t.id)) return;
                t.boqItemIds.forEach((b) => {
                    if (!refs.has(b)) refs.set(b, { productIds: new Set(), materialIds: new Set() });
                    (t.type === "product" ? refs.get(b)!.productIds : refs.get(b)!.materialIds).add(t.id);
                });
            });
            onItemsPatched((items) => items.map((bi: any) => {
                const r = refs.get(bi.id);
                if (!r) return bi;
                const wasString = typeof bi.table_data === "string";
                const td = JSON.parse(JSON.stringify(parseTd(bi.table_data)));
                let changed = false;
                r.productIds.forEach((pid) => { if (applyClassificationToTableData(td, { productId: pid }, savedCat, savedSub)) changed = true; });
                if (r.materialIds.size && applyClassificationToTableData(td, { materialIds: r.materialIds }, savedCat, savedSub)) changed = true;
                return changed ? { ...bi, table_data: wasString ? JSON.stringify(td) : td } : bi;
            }));

            // 2) Update the badge lookups and the browser's cached materials list.
            patchClassification(Array.from(okMaterials), Array.from(okProducts), savedCat, savedSub);
            if (okMaterials.size) { apiFetch("/api/materials", { cache: "reload" }).catch(() => { }); }

            // 3) Reflect in this dialog.
            setCurrent((prev) => {
                const n = { ...prev };
                okProducts.forEach((id) => { n[`p:${id}`] = { category: savedCat, subcategory: savedSub }; });
                okMaterials.forEach((id) => { n[`m:${id}`] = { category: savedCat, subcategory: savedSub }; });
                return n;
            });

            const done = okProducts.size + okMaterials.size;
            const missing = (data.notFound || []).length + (data.invalid || []).length;
            const linked = Number(data?.materials?.rowsUpdated) || 0;
            const text = `${done} record${done === 1 ? "" : "s"} set to ${savedCat} › ${savedSub}`
                + (okMaterials.size && linked > okMaterials.size ? ` (${linked} linked material rows kept in sync)` : "")
                + (missing ? `. ${missing} could not be found and were skipped.` : ".");
            setLastResult(text);
            toast({ title: "Category updated", description: text });
            setSelected(new Set()); setConfirming(false);
        } catch (e: any) {
            const msg = "Network error. No changes were saved.";
            setError(msg);
            toast({ title: "Category update failed", description: msg, variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={(o) => { if (!saving) onOpenChange(o); }}>
            <DialogContent className="max-w-4xl max-h-[90vh] overflow-hidden flex flex-col">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        Change Category / Subcategory
                        <Badge className="bg-indigo-100 text-indigo-700 border-indigo-200 text-[10px] uppercase">Admin only</Badge>
                    </DialogTitle>
                    <DialogDescription>
                        Tick one or more products / materials of this BOM, pick the new category and subcategory, then save.
                        Rates, quantities and approvals are not changed.
                    </DialogDescription>
                </DialogHeader>

                <div className="border rounded-lg p-3 bg-slate-50 space-y-3 shrink-0">
                    <div className="flex items-center gap-3 flex-wrap">
                        <div className="text-xs font-bold text-slate-700">{selectedCount} selected</div>
                        <div className="w-[240px]">
                            <SearchableSelect
                                value={category}
                                onValueChange={(v) => { setCategory(v); setSubcategory(""); setConfirming(false); }}
                                options={categories.map((c) => ({ value: c, label: c }))}
                                placeholder={masterLoading ? "Loading..." : "New category"}
                                searchPlaceholder="Search category..."
                                emptyText="No category found."
                                disabled={masterLoading}
                                className="h-9 text-xs"
                            />
                        </div>
                        <div className="w-[240px]">
                            <SearchableSelect
                                value={subcategory}
                                onValueChange={(v) => { setSubcategory(v); setConfirming(false); }}
                                options={subOptions.map((x) => ({ value: x, label: x }))}
                                placeholder={category ? (subOptions.length ? "New subcategory" : "No subcategories") : "Select category first"}
                                searchPlaceholder="Search subcategory..."
                                emptyText="No subcategory found."
                                disabled={!category}
                                className="h-9 text-xs"
                            />
                        </div>
                        {!confirming ? (
                            <Button size="sm" disabled={!canApply} onClick={() => setConfirming(true)} className="ml-auto bg-indigo-600 hover:bg-indigo-700 text-white">
                                Update selected
                            </Button>
                        ) : (
                            <div className="ml-auto flex items-center gap-2">
                                <Button size="sm" variant="outline" disabled={saving} onClick={() => setConfirming(false)}>Back</Button>
                                <Button size="sm" disabled={saving} onClick={apply} className="bg-emerald-600 hover:bg-emerald-700 text-white">
                                    {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                                    Confirm &amp; save
                                </Button>
                            </div>
                        )}
                    </div>
                    {confirming && (
                        <p className="text-xs text-amber-700 flex items-start gap-1">
                            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                            Set {selectedCount} record(s) to <b>{category} › {subcategory}</b>. Materials are changed on their master record, so the same material in other BOMs follows.
                        </p>
                    )}
                    {error && <p className="text-xs text-red-600 font-medium">{error}</p>}
                    {lastResult && (
                        <p className="text-xs text-emerald-700 font-medium flex items-start gap-1">
                            <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 shrink-0" /> {lastResult}
                        </p>
                    )}
                </div>


                <div className="flex items-center gap-3 flex-wrap">
                    <Tabs value={tab} onValueChange={(v) => { setTab(v as any); setSearch(""); }}>
                        <TabsList>
                            <TabsTrigger value="products">Products ({products.length})</TabsTrigger>
                            <TabsTrigger value="materials">Materials ({materials.length})</TabsTrigger>
                        </TabsList>
                    </Tabs>
                    <div className="relative flex-1 min-w-[180px]">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${tab}...`} className="pl-9 h-9 text-sm" />
                    </div>
                    <label className="flex items-center gap-2 text-xs font-semibold text-slate-600 cursor-pointer">
                        <Checkbox checked={allShownSelected} onCheckedChange={toggleAllShown} disabled={shown.length === 0} />
                        Select all shown ({shown.length})
                    </label>
                </div>

                <div className="flex-1 min-h-[180px] overflow-y-auto border rounded-lg divide-y">
                    {shown.length === 0 ? (
                        <div className="p-8 text-center text-sm text-slate-400">
                            {rows.length === 0 ? `No ${tab} linked to the master list in this BOM.` : "Nothing matches your search."}
                        </div>
                    ) : shown.map((r) => {
                        const key = keyOf(r.id);
                        const info = infoOf(key, r.snap);
                        const isSel = selected.has(key);
                        return (
                            <div key={key} className={`flex items-center gap-3 px-3 py-2 text-sm ${isSel ? "bg-indigo-50/60" : "hover:bg-slate-50"}`}>
                                <Checkbox checked={isSel} onCheckedChange={() => toggle(key)} aria-label={`Select ${r.name}`} />
                                <div className="flex-1 min-w-0">
                                    <div className="font-semibold text-slate-800 truncate">{r.name}</div>
                                    <div className="text-[11px] text-slate-500 truncate">
                                        {info.category || info.subcategory ? (
                                            <>{info.category || "—"} › {info.subcategory || "—"}</>
                                        ) : "No category assigned"}
                                        {"usedIn" in r && (r as MaterialRow).usedIn.length > 0 && (
                                            <> · used in {(r as MaterialRow).usedIn.slice(0, 2).join(", ")}{(r as MaterialRow).usedIn.length > 2 ? ` +${(r as MaterialRow).usedIn.length - 2}` : ""}</>
                                        )}
                                    </div>
                                </div>
                                <Button type="button" variant="ghost" size="sm" className="h-7 text-xs gap-1" onClick={() => editOnly(key)}>
                                    <Pencil className="h-3 w-3" /> Change
                                </Button>
                            </div>
                        );
                    })}
                </div>
                {tab === "materials" && unlinked > 0 && (
                    <p className="text-[11px] text-slate-400">{unlinked} manually typed line(s) are not linked to a master material, so they are not listed.</p>
                )}

            </DialogContent>
        </Dialog>
    );
}

export function AdminBomClassificationButton({
    boqItems, onItemsPatched, isAdmin,
}: {
    boqItems: Boq[];
    onItemsPatched: (updater: (items: any[]) => any[]) => void;
    isAdmin: boolean;
}) {
    const [open, setOpen] = useState(false);
    if (!isAdmin) return null;
    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                title="Change category / subcategory (Admin)"
                aria-label="Change category / subcategory (Admin)"
                className="flex items-center gap-1.5 h-9 px-3 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 text-xs font-bold hover:bg-indigo-100"
            >
                <Shapes className="h-4 w-4" /> Categories
            </button>
            {open && <ClassificationDialog open={open} onOpenChange={setOpen} boqItems={boqItems} onItemsPatched={onItemsPatched} />}
        </>
    );
}