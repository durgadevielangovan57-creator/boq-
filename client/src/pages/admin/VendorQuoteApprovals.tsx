import { useEffect, useState } from "react";
import { Layout } from "@/components/layout/Layout";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, XCircle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useData } from "@/lib/store";
import { VendorQuoteCompare } from "@/components/admin/VendorQuoteCompare";
import { changeType, lineAmount, quoteTotal, rupees, STATUS_LABEL, vqApi } from "@/lib/vendorQuotes";

const BASE = "/api/vendor-quote-approvals";

// Quotes with more items than this start closed and get a search box.
const LONG_QUOTE = 10;

// Heading row and item rows share these columns so everything lines up.
const COLS = "xl:grid xl:grid-cols-[minmax(0,1fr)_60px_110px_110px_100px_120px_190px] xl:gap-4";

const STATUS_STYLE: Record<string, string> = {
    pending: "border-amber-300 bg-amber-50 text-amber-800",
    approved: "border-green-300 bg-green-50 text-green-800",
    rejected: "border-red-300 bg-red-50 text-red-800",
    partially_approved: "border-blue-300 bg-blue-50 text-blue-800",
    not_required: "border-slate-300 bg-slate-50 text-slate-600",
};

const StatusBadge = ({ status }: { status: string }) => (
    <Badge variant="outline" className={STATUS_STYLE[status]}>{STATUS_LABEL[status] || status}</Badge>
);

/** A value in an item row. The label shows only on narrow screens, where there is no heading row. */
const Cell = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div className="flex justify-between gap-3 text-sm xl:block xl:text-right tabular-nums">
        <span className="text-gray-500 xl:hidden">{label}</span>
        <div className="text-right">{children}</div>
    </div>
);

function RateChange({ item }: { item: any }) {
    if (item.item_type === "new" || item.current_rate === null) return <span className="text-gray-400">—</span>;
    const from = Number(item.current_rate);
    const diff = Number(item.proposed_rate) - from;
    if (!diff) return <span className="text-gray-500">No change</span>;
    const sign = diff > 0 ? "+" : "−";
    return (
        <span className={diff > 0 ? "text-rose-700" : "text-green-700"}>
            <span className="block font-medium">{sign}{rupees(Math.abs(diff))}</span>
            {from > 0 && <span className="block text-xs">{sign}{Math.abs((diff / from) * 100).toFixed(1)}%</span>}
        </span>
    );
}

export default function VendorQuoteApprovals() {
    const { toast } = useToast();
    const { refreshMaterials } = useData();
    const [quotes, setQuotes] = useState<any[]>([]);
    const [tab, setTab] = useState<"pending" | "decided">("pending");
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [rejecting, setRejecting] = useState<{ url: string; key: string } | null>(null);
    const [reason, setReason] = useState("");
    const [opened, setOpened] = useState<Record<string, boolean>>({});
    const [search, setSearch] = useState<Record<string, string>>({});

    const error = (e: any) => toast({ title: "Couldn't complete that", description: e.message, variant: "destructive" });
    const load = () => vqApi(BASE).then((d) => setQuotes(d.quotes)).catch(error).finally(() => setLoading(false));
    useEffect(() => { load(); }, []);

    const run = async (fn: () => Promise<void>) => {
        setBusy(true);
        try {
            await fn();
        } catch (e) {
            error(e);
        } finally {
            await load();
            setBusy(false);
        }
    };

    const approve = (item: any) =>
        run(async () => {
            const url = `${BASE}/items/${item.id}/approve`;
            try {
                await vqApi(url, "POST", {});
            } catch (e: any) {
                if (e.code !== "RATE_MOVED" || !window.confirm(`${e.message} Approve ${rupees(item.proposed_rate)} anyway?`)) throw e;
                await vqApi(url, "POST", { confirmRateMoved: true });
            }
            toast({ title: "Approved", description: item.name });
            refreshMaterials?.();
        });

    const approveAll = (quote: any) =>
        run(async () => {
            if (!window.confirm(`Approve all pending items in ${quote.quote_number}?`)) return;
            const r = await vqApi(`${BASE}/${quote.id}/approve-all`, "POST", {});
            toast({
                title: `${r.approved} item(s) approved`,
                description: r.failed.length ? r.failed.join(" ") : undefined,
                variant: r.failed.length ? "destructive" : "default",
            });
            refreshMaterials?.();
        });

    const confirmReject = () =>
        run(async () => {
            await vqApi(rejecting!.url, "POST", { reason });
            toast({ title: "Rejected" });
            setRejecting(null);
            setReason("");
        });

    const rejectBox = (key: string) =>
        rejecting?.key === key && (
            <div className="p-4 bg-red-50 border border-red-200 rounded space-y-2">
                <Textarea placeholder="Reason for rejection (the vendor will see this)" value={reason} onChange={(e) => setReason(e.target.value)} />
                <div className="flex gap-2">
                    <Button size="sm" variant="destructive" disabled={busy || !reason.trim()} onClick={confirmReject}>Confirm rejection</Button>
                    <Button size="sm" variant="outline" onClick={() => setRejecting(null)}>Cancel</Button>
                </div>
            </div>
        );

    const isPending = (q: any) => q.overall_status === "pending";
    const shown = quotes.filter((q) => isPending(q) === (tab === "pending"));
    const openReject = (url: string, key: string) => { setRejecting({ url, key }); setReason(""); };

    const itemRow = (item: any, index: number) => {
        const change = changeType(item.item_type, item.current_rate, item.proposed_rate);
        const moved = item.decision === "pending" && item.item_type === "existing" &&
            item.live_rate !== null && Number(item.live_rate) !== Number(item.current_rate);
        const details = [
            item.code && `Code: ${item.code}`, item.brandname && `Brand: ${item.brandname}`,
            item.modelnumber && `Model: ${item.modelnumber}`,
            [item.category, item.subcategory].filter(Boolean).join(" / "),
            item.hsn_code && `HSN: ${item.hsn_code}`, item.sac_code && `SAC: ${item.sac_code}`,
        ].filter(Boolean);
        return (
            <li key={item.id} className="border-t px-4 py-3 space-y-2">
                <div className={`${COLS} space-y-2 xl:space-y-0 items-start`}>
                    <div className="min-w-0 break-words">
                        <div className="flex flex-wrap items-center gap-2">
                            <p className="font-semibold">{index + 1}. {item.name}</p>
                            <Badge variant="outline" className={`text-[10px] ${change.className}`}>{change.label}</Badge>
                        </div>
                        {!!details.length && <p className="text-xs text-gray-500">{details.join(" · ")}</p>}
                        {item.technicalspecification && <p className="text-xs text-gray-600">{item.technicalspecification}</p>}
                        {item.remarks && <p className="text-xs text-gray-600">Remarks: {item.remarks}</p>}
                    </div>
                    <Cell label="Qty / unit">
                        {item.quantity !== null ? Number(item.quantity) : "—"}
                        {item.unit && <span className="block text-xs text-gray-500">{item.unit}</span>}
                    </Cell>
                    <Cell label="Current rate">
                        {item.item_type === "new" ? <span className="text-gray-400">—</span> : rupees(item.current_rate)}
                        {moved && <span className="block text-xs text-rose-700">Now {rupees(item.live_rate)}</span>}
                    </Cell>
                    <Cell label="New rate"><span className="font-semibold">{rupees(item.proposed_rate)}</span></Cell>
                    <Cell label="Difference"><RateChange item={item} /></Cell>
                    <Cell label="Amount"><span className="font-semibold">{rupees(lineAmount(item.quantity, item.proposed_rate))}</span></Cell>
                    <div className="flex justify-end">
                        {item.decision === "pending" ? (
                            <div className="flex gap-2">
                                <Button size="sm" className="gap-1 bg-green-600 hover:bg-green-700" disabled={busy}
                                    aria-label={`Approve ${item.name}`} onClick={() => approve(item)}>
                                    <CheckCircle2 className="w-4 h-4" />Approve
                                </Button>
                                <Button size="sm" variant="outline" className="gap-1 border-red-300 text-red-700 hover:bg-red-50" disabled={busy}
                                    aria-label={`Reject ${item.name}`} onClick={() => openReject(`${BASE}/items/${item.id}/reject`, item.id)}>
                                    <XCircle className="w-4 h-4" />Reject
                                </Button>
                            </div>
                        ) : (
                            <div className="text-right">
                                <StatusBadge status={item.decision} />
                                {item.decided_by_name && <p className="text-xs text-gray-500 mt-1">by {item.decided_by_name}</p>}
                                {item.reject_reason && <p className="text-xs text-rose-700 break-words">{item.reject_reason}</p>}
                            </div>
                        )}
                    </div>
                </div>
                {rejectBox(item.id)}
            </li>
        );
    };

    return (
        <Layout>
            <div className="space-y-4">
                <div>
                    <h1 className="text-2xl font-bold">Quote Approvals</h1>
                    <p className="text-sm text-gray-600">Quotes created by vendors. Materials change only when you approve.</p>
                </div>
                <div className="flex gap-2">
                    {(["pending", "decided"] as const).map((t) => (
                        <Button key={t} size="sm" variant={tab === t ? "default" : "outline"} onClick={() => setTab(t)}>
                            {t === "pending" ? "Pending" : "History"} ({quotes.filter((q) => isPending(q) === (t === "pending")).length})
                        </Button>
                    ))}
                    <VendorQuoteCompare quotes={quotes} />
                </div>
                {loading && <Loader2 className="w-5 h-5 animate-spin" />}
                {!loading && !shown.length && (
                    <Card><CardContent className="py-10 text-center text-gray-500">
                        {tab === "pending" ? "No quotes waiting for approval." : "No decided quotes yet."}
                    </CardContent></Card>
                )}
                {shown.map((quote) => {
                    const url = `${BASE}/${quote.id}`;
                    const waiting = quote.items.filter((i: any) => i.decision === "pending").length;
                    const facts = [
                        ["Quote no.", quote.quote_number],
                        ["Shop", quote.shop_name || "Shop removed"],
                        ["Vendor", quote.vendor_full_name || quote.vendor_name],
                        ["Submitted", new Date(quote.submitted_at).toLocaleString("en-IN")],
                        ["Valid until", quote.valid_until],
                        ["Expected delivery", quote.delivery_date],
                        ["Completion period", quote.completion_period],
                        ["Total quote amount", rupees(quoteTotal(quote.items.map((i: any) => lineAmount(i.quantity, i.proposed_rate))))],
                    ].filter(([, value]) => value);
                    const long = quote.items.length > LONG_QUOTE;
                    const open = opened[quote.id] ?? !long;
                    const term = (search[quote.id] || "").trim().toLowerCase();
                    // Keep each item's original number while searching.
                    const matches = quote.items
                        .map((item: any, index: number) => ({ item, index }))
                        .filter(({ item }: any) => !term ||
                            [item.name, item.code, item.brandname, item.category].join(" ").toLowerCase().includes(term));
                    return (
                        <Card key={quote.id} className="overflow-hidden">
                            <CardContent className="p-0">
                                <div className="p-4 space-y-3">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <button type="button" aria-expanded={open} className="flex items-center gap-2 text-left"
                                                onClick={() => setOpened((o) => ({ ...o, [quote.id]: !open }))}>
                                                {open ? <ChevronDown className="w-5 h-5 shrink-0" /> : <ChevronRight className="w-5 h-5 shrink-0" />}
                                                <h2 className="text-lg font-semibold break-words">{quote.title}</h2>
                                            </button>
                                            <StatusBadge status={quote.overall_status} />
                                            <span className="text-sm text-gray-500">
                                                {quote.items.length} {quote.items.length === 1 ? "item" : "items"}
                                                {waiting > 0 && `, ${waiting} pending`}
                                            </span>
                                        </div>
                                        {waiting > 0 && (
                                            <div className="flex gap-2">
                                                <Button size="sm" className="bg-green-600 hover:bg-green-700" disabled={busy} onClick={() => approveAll(quote)}>
                                                    Approve all ({waiting})
                                                </Button>
                                                <Button size="sm" variant="destructive" disabled={busy} onClick={() => openReject(`${url}/reject-all`, quote.id)}>
                                                    Reject all ({waiting})
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                    <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
                                        {facts.map(([label, value]) => (
                                            <div key={label}>
                                                <dt className="text-xs text-gray-500">{label}</dt>
                                                <dd className="font-medium">{value}</dd>
                                            </div>
                                        ))}
                                    </dl>
                                    {quote.notes && <p className="text-sm text-gray-600">Notes: {quote.notes}</p>}
                                    {quote.delivery_schedule && <p className="whitespace-pre-line break-words text-sm text-gray-600">Delivery schedule: {quote.delivery_schedule}</p>}
                                    {quote.payment_terms && <p className="whitespace-pre-line break-words text-sm text-gray-600">Payment terms: {quote.payment_terms}</p>}
                                    {rejectBox(quote.id)}
                                </div>
                                {open && (
                                    <>
                                        {long && (
                                            <div className="border-t px-4 py-2 flex flex-wrap items-center gap-3">
                                                <Input className="max-w-sm" placeholder="Search name, code, brand or category"
                                                    aria-label={`Search items in ${quote.title}`} value={search[quote.id] || ""}
                                                    onChange={(e) => setSearch((v) => ({ ...v, [quote.id]: e.target.value }))} />
                                                {term && <span className="text-sm text-gray-500">Showing {matches.length} of {quote.items.length}</span>}
                                            </div>
                                        )}
                                        <div className="max-h-[65vh] overflow-y-auto">
                                            <div className={`${COLS} sticky top-0 z-10 hidden border-t bg-gray-100 px-4 py-2 text-xs font-semibold text-gray-700`}>
                                                <span>Item</span>
                                                <span className="text-right">Qty / unit</span>
                                                <span className="text-right">Current rate</span>
                                                <span className="text-right">New rate</span>
                                                <span className="text-right">Difference</span>
                                                <span className="text-right">Amount</span>
                                                <span className="text-right">{tab === "pending" ? "Action" : "Result"}</span>
                                            </div>
                                            <ul>{matches.map(({ item, index }: any) => itemRow(item, index))}</ul>
                                            {!matches.length && <p className="border-t px-4 py-6 text-center text-sm text-gray-500">No items match your search.</p>}
                                        </div>
                                    </>
                                )}
                            </CardContent>
                        </Card>
                    );
                })}
            </div>
        </Layout>
    );
}