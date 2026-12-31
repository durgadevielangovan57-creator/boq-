
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { VendorQuoteCompare } from "@/components/admin/VendorQuoteCompare";
import { ChevronsUpDown, Eye, Search } from "lucide-react";
import { vqApi, rupees, lineAmount, quoteTotal, STATUS_LABEL } from "@/lib/vendorQuotes";

/** Procurement -> Quotes -> Vendor Quotes. View and compare submitted vendor quotes; nothing is changed. */

const vendorOf = (q: any) => q.shop_name || q.vendor_full_name || q.vendor_name || "Unknown vendor";
const day = (v: unknown) => (v ? new Date(String(v)).toLocaleDateString("en-IN") : "—");
const totalOf = (q: any) => quoteTotal(q.items.map((i: any) => lineAmount(i.quantity ?? 1, i.proposed_rate)));
const selectCls = "h-10 rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500";

export function VendorQuotesView() {
    const [quotes, setQuotes] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [search, setSearch] = useState("");
    const [vendor, setVendor] = useState("");
    const [vendorOpen, setVendorOpen] = useState(false);
    const [validity, setValidity] = useState("all");
    const [status, setStatus] = useState("all");
    const [sort, setSort] = useState("newest");
    const [selected, setSelected] = useState<string[]>([]);
    const [viewing, setViewing] = useState<any>(null);

    const load = () => {
        setLoading(true); setError("");
        vqApi<{ quotes: any[] }>("/api/bom-vendor-quotes")
            .then((d) => setQuotes(d.quotes || []))
            .catch((e) => setError(e.message))
            .finally(() => setLoading(false));
    };
    useEffect(load, []);

    const today = new Date().toLocaleDateString("en-CA");
    const isExpired = (q: any) => !!q.valid_until && String(q.valid_until).slice(0, 10) < today;

    const rows = useMemo(() => quotes.map((q) => ({
        q,
        vendor: vendorOf(q) as string,
        total: totalOf(q),
        text: [q.quote_number, q.title, vendorOf(q), ...q.items.flatMap((i: any) => [i.name, i.brandname, i.code])]
            .filter(Boolean).join(" ").toLowerCase(),
    })), [quotes]);
    const vendors = useMemo(() => Array.from(new Set(rows.map((r) => r.vendor))).sort(), [rows]);
    const statuses = useMemo(() => Array.from(new Set(quotes.map((q) => q.overall_status).filter(Boolean))) as string[], [quotes]);

    const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const visible = rows.filter((r) =>
        terms.every((t) => r.text.includes(t)) &&
        (!vendor || r.vendor === vendor) &&
        (validity === "all" || isExpired(r.q) === (validity === "expired")) &&
        (status === "all" || r.q.overall_status === status));
    if (sort === "high") visible.sort((a, b) => b.total - a.total);
    if (sort === "low") visible.sort((a, b) => a.total - b.total);

    const filtered = !!(search || vendor || validity !== "all" || status !== "all");
    const clear = () => { setSearch(""); setVendor(""); setValidity("all"); setStatus("all"); };
    const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

    return (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
                <div className="relative min-w-[220px] flex-1">
                    <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-slate-400" />
                    <Input type="search" aria-label="Search vendor quotes" placeholder="Search quote #, title, vendor, item"
                        value={search} onChange={(e) => setSearch(e.target.value)} className="h-10 pl-9" />
                </div>
                <Popover open={vendorOpen} onOpenChange={setVendorOpen}>
                    <PopoverTrigger asChild>
                        <button type="button" aria-label="Filter by vendor" className={`${selectCls} flex w-52 items-center justify-between gap-2`}>
                            <span className="truncate">{vendor || "All vendors"}</span>
                            <ChevronsUpDown className="h-4 w-4 shrink-0 text-slate-400" />
                        </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-72 p-0" align="start">
                        <Command>
                            <CommandInput placeholder="Search vendors" />
                            <CommandList className="max-h-64">
                                <CommandEmpty>No vendor found.</CommandEmpty>
                                <CommandGroup>
                                    <CommandItem value="All vendors" onSelect={() => { setVendor(""); setVendorOpen(false); }}>All vendors</CommandItem>
                                    {vendors.map((v) => (
                                        <CommandItem key={v} value={v} onSelect={() => { setVendor(v); setVendorOpen(false); }}>{v}</CommandItem>
                                    ))}
                                </CommandGroup>
                            </CommandList>
                        </Command>
                    </PopoverContent>
                </Popover>
                <select aria-label="Filter by validity" className={selectCls} value={validity} onChange={(e) => setValidity(e.target.value)}>
                    <option value="all">Any validity</option><option value="valid">Valid</option><option value="expired">Expired</option>
                </select>
                <select aria-label="Filter by approval status" className={selectCls} value={status} onChange={(e) => setStatus(e.target.value)}>
                    <option value="all">All statuses</option>
                    {statuses.map((s) => <option key={s} value={s}>{STATUS_LABEL[s] || s}</option>)}
                </select>
                <select aria-label="Sort quotes" className={selectCls} value={sort} onChange={(e) => setSort(e.target.value)}>
                    <option value="newest">Newest first</option><option value="high">Amount: high to low</option><option value="low">Amount: low to high</option>
                </select>
                {filtered && <Button variant="ghost" size="sm" onClick={clear}>Clear</Button>}
            </div>

            <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2 text-sm">
                <span role="status" className="text-slate-600">{visible.length} of {quotes.length} quotes</span>
                <span className="text-slate-600">{selected.length} selected</span>
                {selected.length > 0 && <Button variant="ghost" size="sm" onClick={() => setSelected([])}>Unselect all</Button>}
                <div className="ml-auto flex">
                    <VendorQuoteCompare quotes={quotes} preselected={selected} viewOnly />
                </div>
            </div>

            <div className="max-h-[65vh] overflow-auto">
                <table className="w-full min-w-[860px] text-sm">
                    <thead className="sticky top-0 z-10 bg-slate-100 text-left text-xs uppercase tracking-wide text-slate-600">
                        <tr>
                            <th className="w-12 px-4 py-3"><span className="sr-only">Select</span></th>
                            <th className="px-3 py-3">Quote</th>
                            <th className="px-3 py-3">Vendor</th>
                            <th className="px-3 py-3 text-right">Items</th>
                            <th className="px-3 py-3">Submitted</th>
                            <th className="px-3 py-3">Valid until</th>
                            <th className="px-3 py-3">Status</th>
                            <th className="px-3 py-3 text-right">Amount</th>
                            <th className="px-4 py-3 text-right">View</th>
                        </tr>
                    </thead>
                    <tbody>
                        {visible.map(({ q, vendor: shop, total }) => (
                            <tr key={q.id} className={`border-t border-slate-200 ${selected.includes(q.id) ? "bg-indigo-50" : "hover:bg-slate-50"}`}>
                                <td className="px-4 py-3">
                                    <input type="checkbox" className="h-4 w-4 accent-indigo-600" aria-label={`Select ${q.title} from ${shop}`}
                                        checked={selected.includes(q.id)} onChange={() => toggle(q.id)} />
                                </td>
                                <td className="px-3 py-3"><span className="block font-semibold">{q.title}</span><span className="text-xs text-slate-500">{q.quote_number}</span></td>
                                <td className="px-3 py-3">{shop}</td>
                                <td className="px-3 py-3 text-right tabular-nums">{q.items.length}</td>
                                <td className="whitespace-nowrap px-3 py-3">{day(q.submitted_at)}</td>
                                <td className={`whitespace-nowrap px-3 py-3 ${isExpired(q) ? "text-red-600" : ""}`}>{day(q.valid_until)}{isExpired(q) ? " (expired)" : ""}</td>
                                <td className="px-3 py-3"><Badge variant="outline" className="whitespace-nowrap">{STATUS_LABEL[q.overall_status] || "Submitted"}</Badge></td>
                                <td className="whitespace-nowrap px-3 py-3 text-right font-semibold tabular-nums">{rupees(total)}</td>
                                <td className="px-4 py-3 text-right">
                                    <Button size="icon" variant="outline" aria-label={`View ${q.title} from ${shop}`} onClick={() => setViewing(q)}><Eye className="h-4 w-4" /></Button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                {loading && <p className="p-8 text-center text-sm text-slate-500">Loading vendor quotes...</p>}
                {error && <p role="alert" className="p-8 text-center text-sm text-red-600">{error} <Button variant="link" onClick={load}>Try again</Button></p>}
                {!loading && !error && visible.length === 0 && (
                    <p className="p-8 text-center text-sm text-slate-500">{filtered ? "No quotes match these filters." : "No vendor quotes submitted yet."}</p>
                )}
            </div>

            <Dialog open={!!viewing} onOpenChange={(o) => !o && setViewing(null)}>
                <DialogContent className="flex max-h-[90vh] w-[96vw] max-w-4xl flex-col sm:max-w-4xl">
                    {viewing && (
                        <>
                            <DialogHeader>
                                <DialogTitle>{viewing.title}</DialogTitle>
                                <DialogDescription>{viewing.quote_number}, {vendorOf(viewing)}. Rates exclude tax.</DialogDescription>
                            </DialogHeader>
                            <div className="min-h-0 flex-1 overflow-auto rounded-md border">
                                <table className="w-full min-w-[560px] text-sm">
                                    <thead className="sticky top-0 bg-slate-100 text-left text-xs uppercase text-slate-600">
                                        <tr><th className="p-2">Item</th><th className="p-2">Unit</th><th className="p-2 text-right">Qty</th><th className="p-2 text-right">Rate</th><th className="p-2 text-right">Amount</th></tr>
                                    </thead>
                                    <tbody>
                                        {viewing.items.map((i: any) => (
                                            <tr key={i.id} className="border-t align-top">
                                                <td className="p-2">
                                                    {i.name}
                                                    {(i.brandname || i.technicalspecification) && (
                                                        <span className="block text-xs text-slate-500">{[i.brandname, i.technicalspecification].filter(Boolean).join(", ")}</span>
                                                    )}
                                                </td>
                                                <td className="p-2">{i.unit || "—"}</td>
                                                <td className="p-2 text-right">{i.quantity === null ? "—" : Number(i.quantity)}</td>
                                                <td className="p-2 text-right">{rupees(i.proposed_rate)}</td>
                                                <td className="p-2 text-right">{rupees(lineAmount(i.quantity ?? 1, i.proposed_rate))}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            <dl className="grid gap-2 text-sm sm:grid-cols-2">
                                {[["Payment terms", viewing.payment_terms], ["Delivery schedule", viewing.delivery_schedule],
                                ["Completion period", viewing.completion_period], ["Notes", viewing.notes]]
                                    .filter(([, v]) => v).map(([k, v]) => (
                                        <div key={k}><dt className="text-xs text-slate-500">{k}</dt><dd className="break-words">{v}</dd></div>
                                    ))}
                            </dl>
                            <p className="text-right text-sm font-semibold">Total: {rupees(totalOf(viewing))}</p>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
}