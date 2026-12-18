import React, { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Loader2, Store, Search, CheckCircle2, Copy, ExternalLink, ChevronDown, ChevronUp } from "lucide-react";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

type QuoteMaterial = { materialId: string | null; name: string; unit: string; quantity: number; rate: number };
type ShopGroup = { shopName: string; materials: QuoteMaterial[]; materialCount: number; total: number };

interface GenerateQuoteDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    shopGroups: ShopGroup[];
    projectId?: string | null;
    projectName?: string;
    versionId?: string | null;
    versionLabel?: string;
}

const formatCurrency = (n: number) =>
    `₹${(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

/**
 * NEW, isolated feature: "Generate Quote" button on Generate BOM opens this
 * dialog (same shape as the existing shop/material selection dialog on
 * Generate PO) so the user can pick which shops/vendors to generate a
 * vendor-wise quote for. Under each shop the user can also choose WHICH
 * materials to ask that vendor to quote (sometimes a rate is needed only for
 * certain materials). Confirming creates one quote per shop with only the
 * chosen materials, via /api/fb/quotes/from-bom. The vendor is not shown our
 * own rate; they enter theirs.
 */
export function GenerateQuoteDialog({ open, onOpenChange, shopGroups, projectId, projectName, versionId, versionLabel }: GenerateQuoteDialogProps) {
    const { toast } = useToast();
    // shopName -> indexes (in that shop's materials list) of the materials chosen for the quote.
    // A shop is "selected" when at least one of its materials is chosen.
    const [sel, setSel] = useState<Record<string, Set<number>>>({});
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [search, setSearch] = useState("");
    const [saving, setSaving] = useState(false);
    const [results, setResults] = useState<{ shopName: string; quoteId: string; quoteNumber: string; link: string; materialCount: number; total: number }[] | null>(null);

    useEffect(() => {
        if (open) {
            const all: Record<string, Set<number>> = {};
            shopGroups.forEach((s) => { all[s.shopName] = new Set(s.materials.map((_, i) => i)); });
            setSel(all);
            setExpanded(new Set());
            setSearch("");
            setResults(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const selCount = (shop: ShopGroup) => sel[shop.shopName]?.size || 0;
    const isShopSelected = (shop: ShopGroup) => selCount(shop) > 0;
    const isShopFull = (shop: ShopGroup) => shop.materials.length > 0 && selCount(shop) === shop.materials.length;
    const shopSelectedTotal = (shop: ShopGroup) =>
        shop.materials.reduce((sum, m, i) => (sel[shop.shopName]?.has(i) ? sum + (Number(m.quantity) || 0) * (Number(m.rate) || 0) : sum), 0);

    // Tick / untick a whole shop (all of its materials).
    const toggleShop = (shop: ShopGroup) => {
        setSel((prev) => ({
            ...prev,
            [shop.shopName]: isShopFull(shop) ? new Set<number>() : new Set(shop.materials.map((_, i) => i)),
        }));
    };

    // Tick / untick one material under a shop.
    const toggleMaterial = (shop: ShopGroup, idx: number) => {
        setSel((prev) => {
            const next = new Set(prev[shop.shopName] || []);
            if (next.has(idx)) next.delete(idx); else next.add(idx);
            return { ...prev, [shop.shopName]: next };
        });
    };

    const toggleExpanded = (shopName: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(shopName)) next.delete(shopName); else next.add(shopName);
            return next;
        });
    };

    const filtered = search.trim()
        ? shopGroups.filter((s) => s.shopName.toLowerCase().includes(search.trim().toLowerCase()))
        : shopGroups;

    const allFilteredSelected = filtered.length > 0 && filtered.every((s) => isShopFull(s));
    const someFilteredSelected = filtered.some((s) => isShopSelected(s));

    const toggleAll = () => {
        setSel((prev) => {
            const next = { ...prev };
            filtered.forEach((s) => {
                // Deselect only the currently-filtered shops, or select all their materials
                // (selection outside the filter is kept).
                next[s.shopName] = allFilteredSelected ? new Set<number>() : new Set(s.materials.map((_, i) => i));
            });
            return next;
        });
    };

    const selectedShopCount = shopGroups.filter((s) => isShopSelected(s)).length;
    const selectedMaterialCount = shopGroups.reduce((n, s) => n + selCount(s), 0);
    const grandTotal = shopGroups.reduce((sum, s) => sum + shopSelectedTotal(s), 0);

    const handleConfirm = async () => {
        const chosen = shopGroups
            .filter((s) => isShopSelected(s))
            .map((s) => ({ ...s, materials: s.materials.filter((_, i) => sel[s.shopName]?.has(i)) }));
        if (chosen.length === 0) {
            toast({ title: "Select at least one shop and material", variant: "destructive" });
            return;
        }
        setSaving(true);
        try {
            const res = await apiFetch("/api/fb/quotes/from-bom", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId, projectName, versionId, versionLabel,
                    shops: chosen.map((s) => ({ shopName: s.shopName, materials: s.materials })),
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.message || "Failed to generate quotes");
            setResults(data.quotes || []);
            toast({ title: "Quotes generated", description: `${data.quotes?.length || 0} vendor quote(s) created. Find them in Quotes.` });
        } catch (err: any) {
            toast({ title: "Error", description: err?.message || "Failed to generate quotes", variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    const copyLink = (link: string) => {
        const full = `${window.location.origin}${link}`;
        navigator.clipboard?.writeText(full);
        toast({ title: "Link copied", description: full });
    };

    return (
        <Dialog open={open} onOpenChange={(o) => { if (!saving) onOpenChange(o); }}>
            <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2"><Store className="h-5 w-5" /> Generate Quote</DialogTitle>
                    <DialogDescription>
                        {results
                            ? "Vendor-wise quotes have been generated. Copy each link to send to the vendor."
                            : "Select the shops/vendors you want to generate a quote for. Open a shop to choose which materials to ask for. The vendor will enter their own rates; our rates are not shown to them."}
                    </DialogDescription>
                </DialogHeader>

                {results ? (
                    <div className="space-y-2 py-2">
                        {results.map((r) => (
                            <div key={r.quoteId} className="flex items-center gap-3 p-3 rounded-md border bg-green-50 border-green-200">
                                <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
                                <div className="flex-1 min-w-0">
                                    <div className="text-sm font-semibold text-gray-800 truncate">{r.shopName}</div>
                                    <div className="text-[11px] text-gray-500">{r.quoteNumber} • {r.materialCount} materials • {formatCurrency(r.total)}</div>
                                </div>
                                <Button size="sm" variant="outline" onClick={() => copyLink(r.link)}><Copy className="h-3.5 w-3.5 mr-1" /> Copy Link</Button>
                                <Button size="sm" variant="ghost" onClick={() => window.open(r.link, "_blank")}><ExternalLink className="h-3.5 w-3.5" /></Button>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="space-y-3 py-2">
                        <div className="relative">
                            <Search className="h-4 w-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search shops..." className="pl-8 h-9 text-sm" />
                        </div>
                        <div className="flex items-center justify-between text-xs text-gray-500 font-semibold uppercase">
                            <label className="flex items-center gap-2 cursor-pointer normal-case">
                                <Checkbox
                                    checked={allFilteredSelected ? true : someFilteredSelected ? "indeterminate" : false}
                                    onCheckedChange={toggleAll}
                                />
                                <span>Select all • {filtered.length} shop(s) found</span>
                            </label>
                            <span>{selectedShopCount} shop(s) • {selectedMaterialCount} material(s) • {formatCurrency(grandTotal)}</span>
                        </div>
                        <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
                            {filtered.length === 0 && (
                                <p className="text-sm text-gray-500 py-6 text-center">No shops match your BOM materials.</p>
                            )}
                            {filtered.map((shop) => {
                                const checked = isShopSelected(shop);
                                const isOpen = expanded.has(shop.shopName);
                                return (
                                    <div key={shop.shopName} className={`rounded-md border transition-colors ${checked ? "bg-purple-50 border-purple-200" : "hover:bg-gray-50"}`}>
                                        <div className="flex items-center gap-3 p-3">
                                            <Checkbox
                                                checked={isShopFull(shop) ? true : checked ? "indeterminate" : false}
                                                onCheckedChange={() => toggleShop(shop)}
                                            />
                                            <div className="flex-1 min-w-0 cursor-pointer" onClick={() => toggleExpanded(shop.shopName)}>
                                                <div className="text-sm font-semibold text-gray-800 truncate">{shop.shopName}</div>
                                                <div className="text-[11px] text-gray-500">{selCount(shop)} of {shop.materialCount} material(s) selected</div>
                                            </div>
                                            <div className="text-sm font-bold text-gray-700 shrink-0">{formatCurrency(shopSelectedTotal(shop))}</div>
                                            <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => toggleExpanded(shop.shopName)} aria-label={isOpen ? "Hide materials" : "Choose materials"}>
                                                {isOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                                            </Button>
                                        </div>
                                        {isOpen && (
                                            <div className="border-t bg-white/70 px-3 py-2 space-y-1 max-h-56 overflow-y-auto">
                                                {shop.materials.map((m, i) => (
                                                    <label key={i} className="flex items-center gap-3 py-1.5 cursor-pointer text-sm">
                                                        <Checkbox checked={!!sel[shop.shopName]?.has(i)} onCheckedChange={() => toggleMaterial(shop, i)} />
                                                        <span className="flex-1 min-w-0 truncate text-gray-800">{m.name}</span>
                                                        <span className="text-[11px] text-gray-500 shrink-0">{(Number(m.quantity) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })} {m.unit}</span>
                                                        <span className="text-xs font-semibold text-gray-700 shrink-0 w-20 text-right">{formatCurrency((Number(m.quantity) || 0) * (Number(m.rate) || 0))}</span>
                                                    </label>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                <DialogFooter>
                    {results ? (
                        <Button onClick={() => onOpenChange(false)}>Done</Button>
                    ) : (
                        <>
                            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
                            <Button onClick={handleConfirm} disabled={saving || selectedShopCount === 0} className="bg-purple-600 hover:bg-purple-700">
                                {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                                Confirm
                            </Button>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}