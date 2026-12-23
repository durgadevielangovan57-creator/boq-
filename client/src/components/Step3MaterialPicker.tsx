import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, startTransition } from "react";
import { Search, Loader2, Check, X, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { fuzzySearch } from "@/lib/utils";

/**
 * Material picker used inside the Manage Product -> Step 3 dialogs
 * ("Add Item" and the new "Replace Item").
 *
 * - Category / Sub-category filters: each is its own scrollable list with its own search bar
 * - Main search bar (name / code)
 * - Rows are rendered progressively while scrolling and are memoized, so clicking
 *   "Add" is instant even with thousands of materials in the catalog.
 */

type PickerMaterial = {
    id: string;
    name: string;
    unit?: string;
    rate?: number;
    category?: string;
    subcategory?: string;
    shop_name?: string;
    code?: string;
    is_project_pricing?: boolean;
    [k: string]: any;
};

const ALL = "__ALL__";
const PAGE = 60;

const splitCsv = (v?: string | null) =>
    (v || "").split(",").map(s => s.trim()).filter(Boolean);

const Row = memo(function Row({
    material, added, mode, onPick,
}: { material: PickerMaterial; added: boolean; mode: "add" | "replace"; onPick: (m: PickerMaterial) => void }) {
    return (
        <div className="grid grid-cols-[1fr_60px_120px_90px_84px] gap-2 items-center px-3 py-2 border-b hover:bg-muted/10 text-sm">
            <div className="min-w-0">
                <div className="flex items-center gap-2">
                    <span className="font-medium truncate">{material.name}</span>
                    {material.is_project_pricing && (
                        <Badge className="bg-amber-500 hover:bg-amber-600 text-white text-[9px] px-1.5 py-0 h-4 uppercase tracking-wider">Project Pricing</Badge>
                    )}
                </div>
                <div className="text-[10px] text-muted-foreground truncate">
                    Code: {material.code || material.id}
                    {material.category ? ` • ${material.category}` : ""}
                    {material.subcategory ? ` / ${material.subcategory}` : ""}
                </div>
                {(material.brandName || material.modelNumber) && (
                    <div className="text-[11px] text-slate-600 break-words">
                        {material.brandName ? <span className="mr-3">Brand: <span className="font-semibold">{material.brandName}</span></span> : null}
                        {material.modelNumber ? <span>Model: <span className="font-semibold">{material.modelNumber}</span></span> : null}
                    </div>
                )}
            </div>
            <div className="text-xs">{material.unit || "-"}</div>
            <div className="text-xs truncate">{material.shop_name || "-"}</div>
            <div className="font-bold text-[13px]">₹{Number(material.rate || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
            <div className="text-right">
                <Button
                    size="sm"
                    variant={added ? "secondary" : "outline"}
                    className={added ? "h-8 text-xs font-bold" : "h-8 text-xs font-bold border-primary text-primary hover:bg-primary hover:text-white"}
                    onClick={() => onPick(material)}
                >
                    {added ? <><Check className="h-3 w-3 mr-1" />Added</> : mode === "replace" ? "Select" : "Add"}
                </Button>
            </div>
        </div>
    );
});

function FilterDropdown({
    title, options, value, onChange, allLabel, emptyText,
}: { title: string; options: string[]; value: string; onChange: (v: string) => void; allLabel: string; emptyText: string }) {
    const [open, setOpen] = useState(false);
    const [q, setQ] = useState("");
    useEffect(() => { if (!open) setQ(""); }, [open]);
    const shown = useMemo(() => {
        const s = q.trim().toLowerCase();
        return s ? options.filter(o => o.toLowerCase().includes(s)) : options;
    }, [options, q]);
    const pick = (v: string) => { onChange(v); setOpen(false); };
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button type="button" variant="outline" className={`h-10 w-48 shrink-0 justify-between gap-2 text-sm font-semibold ${value !== ALL ? "border-primary text-primary" : ""}`}>
                    <span className="truncate">{value === ALL ? allLabel : value}</span>
                    <ChevronDown className="h-4 w-4 shrink-0 opacity-60" />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-0 z-[100]">
                <div className="p-2 border-b">
                    <div className="relative">
                        <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                        <Input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={`Search ${title.toLowerCase()}...`} className="h-8 pl-7 text-xs" />
                    </div>
                </div>
                <div className="max-h-64 overflow-y-auto p-1 space-y-0.5" onWheel={e => e.stopPropagation()}>
                    <button type="button" onClick={() => pick(ALL)} className={`w-full text-left text-xs px-2 py-1.5 rounded-md font-semibold ${value === ALL ? "bg-primary text-white" : "hover:bg-muted"}`}>{allLabel}</button>
                    {shown.map(o => (
                        <button key={o} type="button" onClick={() => pick(o)} className={`w-full text-left text-xs px-2 py-1.5 rounded-md ${value === o ? "bg-primary text-white font-semibold" : "hover:bg-muted"}`}>{o}</button>
                    ))}
                    {shown.length === 0 && <div className="text-[11px] text-muted-foreground px-2 py-3 text-center">{emptyText}</div>}
                </div>
            </PopoverContent>
        </Popover>
    );
}

export function Step3MaterialPicker({
    materials, loading, addedIds, mode = "add", onPick, hint,
}: {
    materials: PickerMaterial[];
    loading?: boolean;
    addedIds: Set<string>;
    mode?: "add" | "replace";
    onPick: (m: PickerMaterial) => void;
    hint?: string;
}) {
    const [search, setSearch] = useState("");
    const deferredSearch = useDeferredValue(search);
    const [category, setCategory] = useState(ALL);
    const [subcategory, setSubcategory] = useState(ALL);
    const [visible, setVisible] = useState(PAGE);
    // instant visual feedback for "Add" before the parent finishes re-rendering the big table
    const [localAdded, setLocalAdded] = useState<Set<string>>(new Set());
    const scrollRef = useRef<HTMLDivElement>(null);

    const categories = useMemo(() => {
        const set = new Set<string>();
        materials.forEach(m => splitCsv(m.category).forEach(c => set.add(c)));
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [materials]);

    const subcategories = useMemo(() => {
        const set = new Set<string>();
        materials.forEach(m => {
            if (category !== ALL && !splitCsv(m.category).some(c => c.toLowerCase() === category.toLowerCase())) return;
            splitCsv(m.subcategory).forEach(c => set.add(c));
        });
        return Array.from(set).sort((a, b) => a.localeCompare(b));
    }, [materials, category]);

    const filtered = useMemo(() => {
        const hasCat = category !== ALL;
        const hasSub = subcategory !== ALL;
        return materials.filter(m => {
            if (hasCat && !splitCsv(m.category).some(c => c.toLowerCase() === category.toLowerCase())) return false;
            if (hasSub && !splitCsv(m.subcategory).some(c => c.toLowerCase() === subcategory.toLowerCase())) return false;
            if (deferredSearch && !fuzzySearch(deferredSearch, [m.name || "", m.code || "", m.brandName || "", m.modelNumber || ""])) return false;
            return true;
        });
    }, [materials, category, subcategory, deferredSearch]);

    useEffect(() => {
        setVisible(PAGE);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }, [deferredSearch, category, subcategory]);

    const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200) {
            setVisible(v => (v < filtered.length ? v + PAGE : v));
        }
    }, [filtered.length]);

    const handlePick = useCallback((m: PickerMaterial) => {
        if (mode === "add") setLocalAdded(prev => { const n = new Set(prev); n.add(String(m.id)); return n; });
        // let the click paint first; the parent's heavy table re-render runs as a low-priority update
        startTransition(() => onPick(m));
    }, [mode, onPick]);

    const shownRows = filtered.slice(0, visible);
    const hasFilter = category !== ALL || subcategory !== ALL || !!search;

    return (
        <div className="flex flex-col gap-3 min-h-0 flex-1">
            {hint && <div className="text-xs text-muted-foreground bg-muted/30 border rounded-lg px-3 py-2">{hint}</div>}
            <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[180px]">
                    <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input placeholder="Search by name, code, brand or model..." className="pl-10 h-10" value={search} onChange={e => setSearch(e.target.value)} />
                </div>
                <FilterDropdown
                    title="Category"
                    options={categories}
                    value={category}
                    onChange={v => { setCategory(v); setSubcategory(ALL); }}
                    allLabel="All Categories"
                    emptyText="No categories"
                />
                <FilterDropdown
                    title="Sub Category"
                    options={subcategories}
                    value={subcategory}
                    onChange={setSubcategory}
                    allLabel="All Sub Categories"
                    emptyText="No sub categories"
                />
            </div>
            <div className="flex gap-3 min-h-0 flex-1" style={{ height: "52vh" }}>
                <div className="flex-1 min-w-0 flex flex-col border rounded-xl overflow-hidden bg-white">
                    <div className="grid grid-cols-[1fr_60px_120px_90px_84px] gap-2 px-3 py-2 bg-muted/50 border-b text-xs font-bold">
                        <div>Material Name</div><div>Unit</div><div>Shop</div><div>Rate</div><div className="text-right">Action</div>
                    </div>
                    <div ref={scrollRef} onScroll={onScroll} className="flex-1 min-h-0 overflow-y-auto">
                        {loading ? (
                            <div className="py-10 text-center"><Loader2 className="h-6 w-6 animate-spin mx-auto text-primary" /></div>
                        ) : filtered.length === 0 ? (
                            <div className="py-10 text-center text-sm text-muted-foreground">No matching materials found.</div>
                        ) : (
                            <>
                                {shownRows.map(m => (
                                    <Row key={m.id} material={m} mode={mode} added={addedIds.has(String(m.id)) || localAdded.has(String(m.id))} onPick={handlePick} />
                                ))}
                                {visible < filtered.length && (
                                    <button type="button" onClick={() => setVisible(v => v + PAGE)} className="w-full py-2 text-xs font-semibold text-primary hover:bg-muted/30">
                                        Show more ({filtered.length - visible} remaining)
                                    </button>
                                )}
                            </>
                        )}
                    </div>
                    <div className="flex items-center justify-between px-3 py-1.5 border-t bg-muted/20 text-[11px] text-muted-foreground">
                        <span>{filtered.length} material{filtered.length === 1 ? "" : "s"}</span>
                        {hasFilter && (
                            <button type="button" className="flex items-center gap-1 font-semibold text-primary" onClick={() => { setSearch(""); setCategory(ALL); setSubcategory(ALL); }}>
                                <X className="h-3 w-3" /> Clear filters
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

export default Step3MaterialPicker;