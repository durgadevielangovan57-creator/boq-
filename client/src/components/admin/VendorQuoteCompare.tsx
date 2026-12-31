import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { ArrowLeft, GitCompare } from "lucide-react";
import { rupees, STATUS_LABEL } from "@/lib/vendorQuotes";
import { buildComparison } from "@/lib/vendorQuoteCompare";

const shopOf = (q: any) => q.shop_name || "Shop removed";

/** "Compare Quotes" button + dialog for Quote Approvals. It only reads the quotes; nothing is changed. */
export function VendorQuoteCompare({ quotes, preselected = [], viewOnly = false }: { quotes: any[]; preselected?: string[]; viewOnly?: boolean }) {
    const [open, setOpen] = useState(false);
    const [comparing, setComparing] = useState(false);
    const [selected, setSelected] = useState<string[]>([]);
    const [quoteSearch, setQuoteSearch] = useState("");
    const [itemSearch, setItemSearch] = useState("");
    const [sharedOnly, setSharedOnly] = useState(false);

    // Keep the order in which the admin ticked them.
    const chosen = selected.map((id) => quotes.find((q) => q.id === id)).filter(Boolean) as any[];
    const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

    const term = quoteSearch.trim().toLowerCase();
    const listed = quotes.filter((q) =>
        [q.title, q.quote_number, q.shop_name, q.vendor_full_name, q.vendor_name].join(" ").toLowerCase().includes(term));

    const { rows, summary, commonCount } = buildComparison(chosen);
    const itemTerm = itemSearch.trim().toLowerCase();
    const visible = rows.filter((r) =>
        (!sharedOnly || Object.keys(r.cells).length > 1) && r.name.toLowerCase().includes(itemTerm));

    const showTable = comparing && chosen.length > 1;
    const bestCommon = commonCount ? Math.min(...summary.map((s) => s.commonTotal)) : null;

    const openDialog = () => {
        setSelected(preselected);
        setQuoteSearch("");
        setItemSearch("");
        setSharedOnly(false);
        setComparing(preselected.length > 1);
        setOpen(true);
    };

    return (
        <>
            <Button size="sm" variant="outline" className="ml-auto gap-1" disabled={quotes.length < 2} onClick={openDialog}
                title={quotes.length < 2 ? "At least two quotes are needed" : "Compare quotes side by side"}>
                <GitCompare className="w-4 h-4" />Compare Quotes
            </Button>

            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className={`flex max-h-[90vh] flex-col ${showTable ? "w-[96vw] max-w-[96vw] sm:max-w-[96vw]" : "sm:max-w-[700px]"}`}>
                    <DialogHeader>
                        <DialogTitle>{showTable ? `Comparing ${chosen.length} quotes` : "Compare Quotes"}</DialogTitle>
                        <DialogDescription>
                            {showTable
                                ? `Lowest rate is green, highest is red.${viewOnly ? "" : " Approve or reject from the main page as usual."}`
                                : `Select two or more quotes${viewOnly ? "" : ", from Pending or History"}.`}
                        </DialogDescription>
                    </DialogHeader>

                    {!showTable ? (
                        <>
                            <Input placeholder="Search quote title, number, shop or vendor" aria-label="Search quotes"
                                value={quoteSearch} onChange={(e) => setQuoteSearch(e.target.value)} />
                            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
                                {listed.map((q) => (
                                    <label key={q.id} className="flex cursor-pointer items-start gap-3 rounded-md border p-3 hover:bg-muted/50">
                                        <Checkbox className="mt-0.5" checked={selected.includes(q.id)} onCheckedChange={() => toggle(q.id)} />
                                        <span className="min-w-0 flex-1 break-words">
                                            <span className="block text-sm font-semibold">{q.title}</span>
                                            <span className="block text-xs text-gray-500">
                                                {[q.quote_number, shopOf(q), `${q.items.length} ${q.items.length === 1 ? "item" : "items"}`,
                                                new Date(q.submitted_at).toLocaleDateString("en-IN")].join(" · ")}
                                            </span>
                                        </span>
                                        <Badge variant="outline" className="shrink-0 text-[10px]">{STATUS_LABEL[q.overall_status] || q.overall_status}</Badge>
                                    </label>
                                ))}
                                {!listed.length && <p className="py-6 text-center text-sm text-gray-500">No quotes match your search.</p>}
                            </div>
                            <DialogFooter className="items-center gap-2">
                                <span className="mr-auto text-sm text-gray-500">{chosen.length} selected</span>
                                <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                                <Button disabled={chosen.length < 2} onClick={() => setComparing(true)}>Compare</Button>
                            </DialogFooter>
                        </>
                    ) : (
                        <>
                            <div className="flex flex-wrap items-center gap-3">
                                <Button size="sm" variant="outline" className="gap-1" onClick={() => setComparing(false)}>
                                    <ArrowLeft className="w-4 h-4" />Change selection
                                </Button>
                                <Input className="max-w-xs" placeholder="Search item" aria-label="Search item"
                                    value={itemSearch} onChange={(e) => setItemSearch(e.target.value)} />
                                <label className="flex cursor-pointer items-center gap-2 text-sm">
                                    <Checkbox checked={sharedOnly} onCheckedChange={(v) => setSharedOnly(v === true)} />
                                    Only items in 2 or more quotes
                                </label>
                                <span className="ml-auto text-sm text-gray-500">{visible.length} of {rows.length} items</span>
                            </div>
                            <div className="min-h-0 flex-1 overflow-auto rounded-md border">
                                <table className="w-full border-separate border-spacing-0 text-sm">
                                    <thead>
                                        <tr>
                                            <th className="sticky left-0 top-0 z-30 min-w-[180px] border-b border-r bg-gray-100 p-3 text-left">Item</th>
                                            {chosen.map((q) => (
                                                <th key={q.id} className="sticky top-0 z-20 min-w-[190px] border-b border-r bg-gray-100 p-3 text-left align-top">
                                                    <span className="block">{shopOf(q)}</span>
                                                    <span className="block text-xs font-normal text-gray-600">{q.title}</span>
                                                    <span className="block text-xs font-normal text-gray-500">{q.quote_number}</span>
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {visible.map((row, index) => (
                                            <tr key={index}>
                                                <td className="sticky left-0 z-10 border-b border-r bg-white p-3 align-top">
                                                    <span className="block font-medium">{row.name}</span>
                                                    {row.unit && <span className="block text-xs text-gray-500">per {row.unit}</span>}
                                                    {row.differs && <span className="block text-xs text-amber-700">Brand or spec differs</span>}
                                                </td>
                                                {chosen.map((q) => {
                                                    const item = row.cells[q.id];
                                                    if (!item) return <td key={q.id} className="border-b border-r p-3 text-center text-gray-400">Not quoted</td>;
                                                    const rate = item.proposed_rate === null ? null : Number(item.proposed_rate);
                                                    const rejected = item.decision === "rejected";
                                                    const low = !rejected && row.lowest !== null && rate === row.lowest;
                                                    const high = !rejected && row.highest !== null && rate === row.highest;
                                                    return (
                                                        <td key={q.id} className={`border-b border-r p-3 align-top ${low ? "bg-green-50" : high ? "bg-red-50" : ""}`}>
                                                            <span className={`block text-base font-semibold tabular-nums ${rejected ? "text-gray-400 line-through" : low ? "text-green-700" : high ? "text-red-700" : ""}`}>
                                                                {rupees(item.proposed_rate)}
                                                            </span>
                                                            {low && <span className="block text-xs font-medium text-green-700">Lowest</span>}
                                                            {high && rate !== null && row.lowest! > 0 && (
                                                                <span className="block text-xs text-red-700">+{(((rate - row.lowest!) / row.lowest!) * 100).toFixed(1)}% over lowest</span>
                                                            )}
                                                            {rejected && <span className="block text-xs text-gray-500">Rejected</span>}
                                                            {item.quantity !== null && <span className="block text-xs text-gray-500">Qty {Number(item.quantity)}</span>}
                                                            {item.current_rate !== null && <span className="block text-xs text-gray-500">Current {rupees(item.current_rate)}</span>}
                                                            {item.brandname && <span className="block text-xs text-gray-600">Brand: {item.brandname}</span>}
                                                            {item.technicalspecification && <span className="block break-words text-xs text-gray-600">{item.technicalspecification}</span>}
                                                        </td>
                                                    );
                                                })}
                                            </tr>
                                        ))}
                                        {!visible.length && (
                                            <tr><td colSpan={chosen.length + 1} className="p-6 text-center text-gray-500">No items to show.</td></tr>
                                        )}
                                    </tbody>
                                    <tfoot>
                                        <tr>
                                            <td className="sticky left-0 z-10 border-b border-r bg-gray-50 p-3 font-semibold">
                                                Quote total
                                                <span className="block text-xs font-normal text-gray-500">All its items, rate × qty</span>
                                            </td>
                                            {summary.map((s) => (
                                                <td key={s.quoteId} className="border-b border-r bg-gray-50 p-3 font-semibold tabular-nums">{rupees(s.total)}</td>
                                            ))}
                                        </tr>
                                        <tr>
                                            <td className="sticky left-0 z-10 border-b border-r bg-gray-50 p-3 font-semibold">
                                                Common items total
                                                <span className="block text-xs font-normal text-gray-500">
                                                    {commonCount} in every quote, at the first quote's qty
                                                </span>
                                            </td>
                                            {summary.map((s) => (
                                                <td key={s.quoteId} className={`border-b border-r p-3 font-semibold tabular-nums ${bestCommon === s.commonTotal ? "bg-green-50 text-green-700" : "bg-gray-50"}`}>
                                                    {commonCount ? rupees(s.commonTotal) : "—"}
                                                </td>
                                            ))}
                                        </tr>
                                        <tr>
                                            <td className="sticky left-0 z-10 border-r bg-gray-50 p-3 font-semibold">Items with lowest rate</td>
                                            {summary.map((s) => (
                                                <td key={s.quoteId} className="border-r bg-gray-50 p-3 font-semibold">{s.lowestCount}</td>
                                            ))}
                                        </tr>
                                    </tfoot>
                                </table>
                            </div>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}