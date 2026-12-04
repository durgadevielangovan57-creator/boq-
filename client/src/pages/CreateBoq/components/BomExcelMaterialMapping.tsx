import React, { useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Store, Search } from "lucide-react";
import { MaterialShopMappingDialog, MappingRow } from "@/components/MaterialShopMappingDialog";

/**
 * "Map to Shop" for materials that were loaded through BOM → Import from Excel.
 *
 * Read-only on the BOM: it only LOOKS at the already-imported lines (table_data.import_source
 * === "excel") that the page has loaded. It never changes the Excel import, the line items,
 * calculations or export. Submitting creates pending material submissions for admin approval.
 */

type Props = {
    boqItems: { id: string; table_data: any }[];
    versionId: string | null;
    disabled?: boolean;
};

const parseTd = (td: any) => {
    if (!td) return {};
    if (typeof td === "string") { try { return JSON.parse(td); } catch { return {}; } }
    return td;
};

export function BomExcelMaterialMapping({ boqItems, versionId, disabled }: Props) {
    const [pickOpen, setPickOpen] = useState(false);
    const [mapOpen, setMapOpen] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [search, setSearch] = useState("");

    // The Excel-imported lines already loaded on this BOM version
    const lines = useMemo<MappingRow[]>(() => {
        const out: MappingRow[] = [];
        for (const it of boqItems || []) {
            const td = parseTd(it.table_data);
            if (td.import_source !== "excel") continue;
            const s = Array.isArray(td.step11_items) ? td.step11_items[0] : null;
            const name = String(s?.title || td.product_name || "").trim();
            if (!name) continue;
            const rate = Number(s?.supply_rate ?? 0) + Number(s?.install_rate ?? 0) || Number(td.finalize_rate ?? 0) || 0;
            out.push({
                key: String(it.id),
                name,
                unit: String(s?.unit || td.unit || ""),
                rate,
                boq_item_id: String(it.id),
            });
        }
        return out;
    }, [boqItems]);

    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        return q ? lines.filter((l) => l.name.toLowerCase().includes(q)) : lines;
    }, [lines, search]);

    const allShownSelected = shown.length > 0 && shown.every((l) => selected.has(l.key));
    const toggle = (k: string) => setSelected((p) => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n; });
    const toggleAll = () => setSelected((p) => {
        const n = new Set(p);
        if (allShownSelected) shown.forEach((l) => n.delete(l.key)); else shown.forEach((l) => n.add(l.key));
        return n;
    });

    const chosen = useMemo(() => lines.filter((l) => selected.has(l.key)), [lines, selected]);

    return (
        <>
            <Button
                onClick={() => setPickOpen(true)}
                variant="outline"
                className="border-violet-200 h-9 px-4 text-xs font-bold shadow-sm bg-white flex items-center gap-2 text-violet-700 hover:bg-violet-50"
                disabled={disabled || !versionId || lines.length === 0}
                title={lines.length === 0 ? "Import materials from Excel first" : "Select Excel materials and map them to a shop"}
            >
                <Store className="h-4 w-4" /> Map to Shop{lines.length ? ` (${lines.length})` : ""}
            </Button>

            <Dialog open={pickOpen} onOpenChange={setPickOpen}>
                <DialogContent className="max-w-3xl max-h-[85vh] flex flex-col">
                    <DialogHeader>
                        <DialogTitle>Select materials to map to a shop</DialogTitle>
                        <DialogDescription>
                            These are the materials loaded from your Excel upload. Select all or only the ones you want — you do not have to map every material.
                        </DialogDescription>
                    </DialogHeader>

                    <div className="flex items-center gap-3">
                        <div className="relative flex-1">
                            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search materials…" className="pl-9 h-9" />
                        </div>
                        <label className="flex items-center gap-2 text-sm font-medium cursor-pointer select-none">
                            <Checkbox checked={allShownSelected} onCheckedChange={toggleAll} /> Select all{search ? " (filtered)" : ""}
                        </label>
                    </div>

                    <div className="flex-1 overflow-auto border rounded-md divide-y">
                        {shown.map((l) => (
                            <label key={l.key} className="flex items-center gap-3 px-3 py-2 hover:bg-slate-50 cursor-pointer">
                                <Checkbox checked={selected.has(l.key)} onCheckedChange={() => toggle(l.key)} />
                                <span className="flex-1 text-sm line-clamp-2">{l.name}</span>
                                <span className="text-xs text-slate-500 w-16 text-right">{l.unit || "-"}</span>
                                <span className="text-sm font-semibold text-green-700 w-24 text-right">₹{Number(l.rate || 0).toLocaleString("en-IN")}</span>
                            </label>
                        ))}
                        {shown.length === 0 && <div className="p-6 text-center text-sm text-slate-500">No materials found.</div>}
                    </div>

                    <DialogFooter className="items-center gap-2">
                        <span className="text-xs text-slate-500 mr-auto">{selected.size} of {lines.length} selected</span>
                        <Button variant="outline" onClick={() => setPickOpen(false)}>Cancel</Button>
                        <Button
                            disabled={chosen.length === 0}
                            onClick={() => { setPickOpen(false); setMapOpen(true); }}
                        >
                            Assign to Shop ({chosen.length})
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <MaterialShopMappingDialog
                open={mapOpen}
                onOpenChange={setMapOpen}
                source="bom_excel"
                rows={chosen}
                boqVersionId={versionId}
                onSubmitted={() => setSelected(new Set())}
            />
        </>
    );
}