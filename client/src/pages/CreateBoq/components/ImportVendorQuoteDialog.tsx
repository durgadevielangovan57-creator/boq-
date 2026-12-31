import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Check, ChevronDown, Search } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { vqApi, rupees, lineAmount, quoteTotal } from "@/lib/vendorQuotes";

/**
 * Generate BOM -> Import Vendor Quote. Copies a submitted vendor quote into the
 * BOM as one product group, or one product per line. The quote itself is only read, never changed.
 */
type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    projectId: string | null | undefined;
    versionId: string | null | undefined;
    needsReason: boolean;
    boqItems: any[];
    onImported: () => void;
};

const qtyOf = (i: any) => (Number(i.quantity) > 0 ? Number(i.quantity) : 1);

const tableDataOf = (b: any) => {
    if (typeof b.table_data !== "string") return b.table_data || {};
    try { return JSON.parse(b.table_data); } catch { return {}; }
};

export function ImportVendorQuoteDialog({ open, onOpenChange, projectId, versionId, needsReason, boqItems, onImported }: Props) {
    const { toast } = useToast();
    const [quotes, setQuotes] = useState<any[]>([]);
    const [selectedId, setSelectedId] = useState("");
    const [search, setSearch] = useState("");
    const [reason, setReason] = useState("");
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [importing, setImporting] = useState(false);
    const [mode, setMode] = useState<"group" | "separate">("group");
    const [groupName, setGroupName] = useState("");
    const [excluded, setExcluded] = useState<string[]>([]);
    const [vendor, setVendor] = useState("");
    const [validity, setValidity] = useState("all");
    const [sort, setSort] = useState("newest");
    const [hideImported, setHideImported] = useState(false);
    const [vendorOpen, setVendorOpen] = useState(false);
    const [vendorSearch, setVendorSearch] = useState("");

    useEffect(() => {
        if (!open) return;
        setSelectedId(""); setMode("group"); setSearch(""); setVendor(""); setValidity("all"); setSort("newest"); setHideImported(false); setVendorOpen(false); setReason(""); setError(""); setLoading(true);
        vqApi<{ quotes: any[] }>("/api/bom-vendor-quotes")
            .then((d) => setQuotes(d.quotes || []))
            .catch((e) => setError(e.message))
            .finally(() => setLoading(false));
    }, [open]);

    // Tracked per line, so the remaining lines of a partly imported quote can still be added.
    const imported = new Set(boqItems.flatMap((b) => (tableDataOf(b).step11_items || []).map((i: any) => i.vendor_quote_item_id)).filter(Boolean));
    const vendorOf = (q: any) => q.shop_name || q.vendor_full_name || q.vendor_name || "Unknown vendor";
    const totalOf = (q: any) => quoteTotal(q.items.map((i: any) => lineAmount(qtyOf(i), i.proposed_rate)));
    const quote = quotes.find((q) => q.id === selectedId);
    const today = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
    const isExpired = (q: any) => !!q.valid_until && String(q.valid_until).slice(0, 10) < today;
    const fullyImported = (q: any) => q.items.length > 0 && q.items.every((i: any) => imported.has(i.id));

    // Search text and totals are prepared once per load, not on every keystroke.
    const rows = useMemo(
        () => quotes.map((q) => ({
            q,
            vendor: vendorOf(q) as string,
            total: totalOf(q) as number,
            text: [q.quote_number, q.title, vendorOf(q), ...q.items.flatMap((i: any) => [i.name, i.brandname, i.code])]
                .filter(Boolean).join(" ").toLowerCase(),
        })),
        [quotes],
    );
    const vendors = useMemo(() => Array.from(new Set(rows.map((r) => r.vendor))).sort(), [rows]);
    const terms = useDeferredValue(search).trim().toLowerCase().split(/\s+/).filter(Boolean);
    const visible = rows
        .filter((r) => terms.every((t) => r.text.includes(t)))
        .filter((r) => !vendor || r.vendor === vendor)
        .filter((r) => validity === "all" || isExpired(r.q) === (validity === "expired"))
        .filter((r) => !hideImported || !fullyImported(r.q));
    if (sort === "high") visible.sort((x, y) => y.total - x.total);
    if (sort === "low") visible.sort((x, y) => x.total - y.total);
    if (sort === "expiry") visible.sort((x, y) => String(x.q.valid_until || "9999").localeCompare(String(y.q.valid_until || "9999")));

    const vendorMatches = vendors.filter((v) => v.toLowerCase().includes(vendorSearch.trim().toLowerCase()));
    const pickVendor = (v: string) => { setVendor(v); setVendorOpen(false); };
    const filtered = !!(search || vendor || validity !== "all" || hideImported);
    const clearFilters = () => { setSearch(""); setVendor(""); setValidity("all"); setHideImported(false); };
    const selectQuote = (q: any) => { setSelectedId(q.id); setGroupName(`${q.title} (${q.quote_number} - ${vendorOf(q)})`); setExcluded([]); };
    const available: any[] = quote ? quote.items.filter((i: any) => !imported.has(i.id)) : [];
    const picked: any[] = quote ? quote.items.filter((i: any) => !imported.has(i.id) && !excluded.includes(i.id)) : [];
    const noQty = quote ? picked.filter((i: any) => !(Number(i.quantity) > 0)).length : 0;
    const rejected = quote ? picked.filter((i: any) => i.decision === "rejected").length : 0;
    const canImport = picked.length > 0 && (mode === "separate" || !!groupName.trim()) && !importing && (!needsReason || !!reason.trim());

    const handleImport = async () => {
        if (!canImport || !projectId || !versionId) return;
        setImporting(true);
        const shop = vendorOf(quote);
        const items = picked.map((i: any, idx: number) => ({
            id: i.material_id || i.result_material_id || `vq-item-${i.id}`,
            title: i.name,
            description: i.technicalspecification || i.name,
            unit: i.unit || "nos",
            qty: qtyOf(i),
            supply_rate: Number(i.proposed_rate) || 0,
            install_rate: 0,
            manual: true,
            location: "Main Area",
            s_no: idx + 1,
            shop_name: shop,
            category: i.category || "General",
            code: i.code,
            brandname: i.brandname,
            modelnumber: i.modelnumber,
            technicalspecification: i.technicalspecification,
            hsn_code: i.hsn_code,
            sac_code: i.sac_code,
            remarks: i.remarks,
            vendor_quote_item_id: i.id,
            vendor_quoted_qty: i.quantity === null ? null : Number(i.quantity),
            vendor_quoted_rate: Number(i.proposed_rate) || 0,
        }));
        const groups = mode === "group"
            ? [{ estimator: `vendor_quote_${quote.id}`, name: groupName.trim(), description: quote.notes || quote.title, items }]
            : items.map((it: any) => ({
                estimator: `vq_${it.vendor_quote_item_id}`,
                name: it.title,
                description: it.description,
                items: [{ ...it, s_no: 1 }],
            }));
        let added = 0;
        try {
            for (const group of groups) {
                const res = await apiFetch("/api/boq-items", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        project_id: projectId,
                        version_id: versionId,
                        // boq_items.estimator is VARCHAR(50)
                        estimator: group.estimator.slice(0, 50),
                        reason: reason.trim() || undefined,
                        table_data: {
                            product_name: group.name,
                            category: "General",
                            category_name: "General",
                            finalize_description: group.description,
                            step11_items: group.items,
                            vendor_quote_id: quote.id,
                            vendor_quote_number: quote.quote_number,
                            vendor_quote_title: quote.title,
                            vendor_name: shop,
                            shop_id: quote.shop_id,
                            quote_submitted_at: quote.submitted_at,
                            quote_valid_until: quote.valid_until,
                            payment_terms: quote.payment_terms,
                            delivery_schedule: quote.delivery_schedule,
                            delivery_date: quote.delivery_date,
                            completion_period: quote.completion_period,
                        },
                    }),
                });
                if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `Request failed (${res.status})`);
                added += group.items.length;
            }
            toast({ title: "Quote imported", description: `${added} items added from ${quote.quote_number}.` });
            onOpenChange(false);
        } catch (e: any) {
            toast({ title: "Import failed", description: `${added} of ${items.length} items added. ${e.message}`, variant: "destructive" });
        } finally {
            setImporting(false);
            onImported();
        }
    };

    const selectCls = "h-9 min-w-0 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 shadow-sm hover:border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500";

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                onEscapeKeyDown={(e) => { if (vendorOpen) { e.preventDefault(); setVendorOpen(false); } }}
                className="flex h-[92vh] w-[96vw] max-w-6xl sm:max-w-6xl flex-col gap-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-0 shadow-2xl outline-none focus:outline-none focus-visible:outline-none focus:ring-0">
                <DialogHeader className="flex-row flex-wrap items-baseline gap-x-3 gap-y-0 space-y-0 border-b border-slate-200 px-4 py-2.5 pr-12 text-left">
                    <DialogTitle className="text-base text-slate-900">Import vendor quote</DialogTitle>
                    <DialogDescription className="text-xs text-slate-500">Select a quote, then choose items. Rates exclude tax.</DialogDescription>
                </DialogHeader>

                <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2">
                    <div className="relative w-full sm:w-64">
                        <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                        <Input
                            type="search"
                            autoFocus
                            aria-label="Search quotes"
                            placeholder="Search quotes or items"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="h-9 rounded-lg border-slate-200 bg-white pl-9"
                        />
                    </div>
                    <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setVendorOpen(false); }}>
                        <button
                            type="button"
                            aria-label={`Filter by vendor: ${vendor || "All vendors"}`}
                            aria-expanded={vendorOpen}
                            className={`${selectCls} flex w-52 items-center justify-between gap-2`}
                            onClick={() => { setVendorSearch(""); setVendorOpen((o) => !o); }}
                        >
                            <span className="truncate">{vendor || "All vendors"}</span>
                            <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
                        </button>
                        {vendorOpen && (
                            <div tabIndex={-1} className="absolute left-0 top-full z-20 mt-1 w-72 rounded-lg border border-slate-200 bg-white p-2 shadow-xl">
                                <Input
                                    autoFocus
                                    aria-label="Search vendors"
                                    placeholder="Search vendors"
                                    value={vendorSearch}
                                    onChange={(e) => setVendorSearch(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === "Enter" && vendorMatches.length) pickVendor(vendorMatches[0]); }}
                                    className="h-9"
                                />
                                <div className="mt-1 max-h-60 overflow-y-auto overscroll-contain">
                                    {["", ...vendorMatches].map((v) => (
                                        <button
                                            key={v}
                                            type="button"
                                            aria-pressed={vendor === v}
                                            onClick={() => pickVendor(v)}
                                            className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-indigo-50 focus:bg-indigo-50 focus:outline-none"
                                        >
                                            <span>{v || "All vendors"}</span>
                                            {vendor === v && <Check aria-hidden="true" className="h-4 w-4 shrink-0 text-indigo-600" />}
                                        </button>
                                    ))}
                                    {vendorMatches.length === 0 && <p className="px-2 py-2 text-sm text-slate-500">No vendor found.</p>}
                                </div>
                            </div>
                        )}
                    </div>
                    <select aria-label="Filter by validity" className={selectCls} value={validity} onChange={(e) => setValidity(e.target.value)}>
                        <option value="all">Any validity</option>
                        <option value="valid">Valid</option>
                        <option value="expired">Expired</option>
                    </select>
                    <select aria-label="Sort quotes" className={selectCls} value={sort} onChange={(e) => setSort(e.target.value)}>
                        <option value="newest">Default order</option>
                        <option value="high">Amount: high to low</option>
                        <option value="low">Amount: low to high</option>
                        <option value="expiry">Expiring first</option>
                    </select>
                    <label className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 shadow-sm">
                        <input type="checkbox" className="h-4 w-4 accent-indigo-600" checked={hideImported} onChange={(e) => setHideImported(e.target.checked)} />
                        Hide imported
                    </label>
                    {filtered && <Button variant="ghost" size="sm" onClick={clearFilters}>Clear filters</Button>}
                    <span className="ml-auto text-xs font-medium text-slate-500" role="status">{visible.length} of {quotes.length} quotes</span>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-3 bg-slate-50 p-3 md:flex-row">
                    <div role="radiogroup" aria-label="Vendor quotes" className="max-h-[35%] shrink-0 space-y-2 overflow-y-auto overscroll-contain rounded-xl border border-slate-200 bg-white p-2 md:max-h-none md:w-[320px]">
                        {loading && <p className="p-4 text-sm text-slate-600">Loading quotes...</p>}
                        {error && <p className="p-4 text-sm text-red-600" role="alert">{error}</p>}
                        {!loading && !error && visible.length === 0 && (
                            <p className="p-4 text-sm text-slate-600">{filtered ? "No quotes match these filters." : "No submitted vendor quotes found."}</p>
                        )}
                        {visible.map(({ q, vendor: shop, total }) => (
                            <label key={q.id} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-indigo-500 ${q.id === selectedId ? "border-indigo-500 bg-indigo-50" : "border-slate-200 hover:border-indigo-300 hover:bg-slate-50"}`}>
                                <input type="radio" name="vendor-quote" className="mt-0.5 h-4 w-4 shrink-0 accent-indigo-600" checked={q.id === selectedId} onChange={() => selectQuote(q)} />
                                <span className="min-w-0 flex-1">
                                    <span className="flex items-start justify-between gap-2">
                                        <span className="break-words font-semibold">{q.title}</span>
                                        <span className="whitespace-nowrap font-semibold tabular-nums">{rupees(total)}</span>
                                    </span>
                                    <span className="block text-xs text-slate-600">{shop}</span>
                                    <span className="block text-xs text-slate-500">{q.quote_number}, {q.items.length} items</span>
                                    {q.valid_until && (
                                        <span className={`block text-xs ${isExpired(q) ? "text-red-600" : "text-slate-500"}`}>
                                            {isExpired(q) ? "Expired on" : "Valid until"} {q.valid_until}
                                        </span>
                                    )}
                                    {fullyImported(q) && <span className="mt-1 inline-block rounded bg-amber-100 px-1.5 text-xs text-amber-800">Already in this BOM</span>}
                                </span>
                            </label>
                        ))}
                    </div>

                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white">
                        {!quote ? (
                            <p className="m-auto p-6 text-sm text-slate-600">Select a quote to see its items.</p>
                        ) : (
                            <>
                                <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-2 text-sm">
                                    <fieldset className="inline-flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1">
                                        <legend className="sr-only">How to add the items</legend>
                                        <label className={`flex cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 font-medium ${mode === "group" ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600"}`}>
                                            <input type="radio" name="vq-mode" className="accent-indigo-600" checked={mode === "group"} onChange={() => setMode("group")} />
                                            Add as one product
                                        </label>
                                        <label className={`flex cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 font-medium ${mode === "separate" ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600"}`}>
                                            <input type="radio" name="vq-mode" className="accent-indigo-600" checked={mode === "separate"} onChange={() => setMode("separate")} />
                                            Add each item separately
                                        </label>
                                    </fieldset>
                                    {mode === "group" && (
                                        <Input aria-label="Product name in BOM" placeholder="Product name in BOM" value={groupName} onChange={(e) => setGroupName(e.target.value)} className="h-9 min-w-[200px] flex-1 rounded-lg border-slate-200" />
                                    )}
                                </div>

                                <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
                                    <table className="w-full min-w-[520px] text-sm">
                                        <thead className="sticky top-0 border-b border-slate-200 bg-slate-100 text-xs uppercase tracking-wide text-slate-600">
                                            <tr>
                                                <th scope="col" className="w-12 px-3 py-2">
                                                    <input
                                                        type="checkbox"
                                                        aria-label="Select all items"
                                                        checked={available.length > 0 && picked.length === available.length}
                                                        disabled={available.length === 0}
                                                        onChange={(e) => setExcluded(e.target.checked ? [] : available.map((i: any) => i.id))}
                                                    />
                                                </th>
                                                <th scope="col" className="px-2 py-2 text-left">Item</th>
                                                <th scope="col" className="px-2 py-2 text-left">Unit</th>
                                                <th scope="col" className="px-2 py-2 text-right">Qty</th>
                                                <th scope="col" className="px-2 py-2 text-right">Rate</th>
                                                <th scope="col" className="px-3 py-2 text-right">Amount</th>
                                            </tr>
                                        </thead>
                                        <tbody className="border-b border-slate-200 text-slate-700">
                                            {quote.items.map((i: any) => (
                                                <tr key={i.id} className={`border-t border-slate-200 align-top ${imported.has(i.id) ? "text-slate-400" : "hover:bg-slate-50"}`}>
                                                    <td className="px-3 py-2 text-center">
                                                        <input
                                                            type="checkbox"
                                                            aria-label={`Select ${i.name}`}
                                                            checked={!imported.has(i.id) && !excluded.includes(i.id)}
                                                            disabled={imported.has(i.id)}
                                                            onChange={() => setExcluded((p) => (p.includes(i.id) ? p.filter((x) => x !== i.id) : [...p, i.id]))}
                                                        />
                                                    </td>
                                                    <td className="px-2 py-2">
                                                        {i.name}{i.brandname ? `, ${i.brandname}` : ""}
                                                        {i.decision === "rejected" && <span className="ml-1 text-xs text-red-600">(rate rejected)</span>}
                                                    </td>
                                                    <td className="px-2 py-2">{i.unit || "nos"}</td>
                                                    <td className="px-2 py-2 text-right tabular-nums">{qtyOf(i)}</td>
                                                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">{rupees(i.proposed_rate)}</td>
                                                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{rupees(lineAmount(qtyOf(i), i.proposed_rate))}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </>
                        )}
                    </div>
                </div>

                <div className="space-y-2 border-t border-slate-200 bg-white px-4 py-2.5">
                    {quote && picked.length === 0 && (
                        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                            {fullyImported(quote)
                                ? "All items of this quote are already in this BOM. To import them again, delete that product from the BOM first."
                                : "Tick at least one item to import."}
                        </p>
                    )}
                    {noQty > 0 && <p className="text-xs text-amber-700">{noQty} item(s) have no quantity and will be imported as 1. Edit them in the BOM.</p>}
                    {rejected > 0 && <p className="text-xs text-red-600">{rejected} item(s) had their rate rejected in Quote Approvals. Check them before using this BOM.</p>}
                    {needsReason && picked.length > 0 && (
                        <Input aria-label="Reason for adding these items" placeholder="Reason for adding these items (required for amended versions)" value={reason} onChange={(e) => setReason(e.target.value)} className="bg-white" />
                    )}
                    <DialogFooter className="flex-row flex-wrap items-center justify-end gap-2">
                        <p className="mr-auto text-sm" aria-live="polite">
                            {picked.length > 0 && <>{picked.length} selected, <span className="font-semibold tabular-nums">{rupees(quoteTotal(picked.map((i) => lineAmount(qtyOf(i), i.proposed_rate))))}</span></>}
                        </p>
                        <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                        <Button className="min-w-[140px] bg-indigo-600 text-white hover:bg-indigo-700" onClick={handleImport} disabled={!canImport}>{importing ? "Importing..." : `Import ${picked.length || ""} items`}</Button>
                    </DialogFooter>
                </div>
            </DialogContent>
        </Dialog>
    );
}