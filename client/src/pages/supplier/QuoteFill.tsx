import { useState, useEffect } from "react";
import { SupplierLayout } from "@/components/layout/SupplierLayout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReceiptText, ArrowLeft, Save, Send, Plus, Trash2, Search, ArrowUpDown, FileText, MoreHorizontal, Copy, RefreshCw, ExternalLink, Pencil } from "lucide-react";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cloneFromOwnQuote, cloneFromReceivedQuote } from "@/lib/vendorQuoteClone";
import { useAuth } from "@/lib/auth-context";
import { VendorQuoteDialog } from "@/components/supplier/VendorQuoteDialog";
import { STATUS_LABEL, vqApi } from "@/lib/vendorQuotes";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import "../tenders-glass.css";

function QuoteFillView({ quoteId, onBack }: { quoteId: string; onBack: () => void }) {
    const { toast } = useToast();
    const [quote, setQuote] = useState<any>(null);
    const [items, setItems] = useState<any[]>([]);
    const [recipient, setRecipient] = useState<any>(null);
    const [rates, setRates] = useState<Record<string, { rate: string; remarks: string }>>({});
    const [saving, setSaving] = useState(false);

    const load = () => {
        apiFetch(`/api/fb/vendor/quotes/${quoteId}`)
            .then((r) => r.json())
            .then((d) => {
                setQuote(d.quote);
                setItems(d.items || []);
                setRecipient(d.recipient);
                const r: Record<string, { rate: string; remarks: string }> = {};
                (d.items || []).forEach((it: any) => {
                    const existing = (d.myResponses || []).find((x: any) => x.item_id === it.id);
                    r[it.id] = { rate: existing?.rate ?? "", remarks: existing?.remarks ?? "" };
                });
                setRates(r);
            })
            .catch(() => { });
    };

    useEffect(load, [quoteId]);

    const isSubmitted = recipient?.status === "Submitted";

    const setRate = (itemId: string, patch: any) => setRates((prev) => ({ ...prev, [itemId]: { ...prev[itemId], ...patch } }));

    const save = async (submit: boolean) => {
        if (submit) {
            const missing = items.some((it) => {
                const rate = rates[it.id]?.rate;
                return rate === undefined || rate === null || String(rate).trim() === "" || isNaN(Number(rate));
            });
            if (missing) {
                toast({ title: "Missing rates", description: "Please enter a rate for every item before submitting.", variant: "destructive" });
                return;
            }
        }
        setSaving(true);
        try {
            const responses = items.map((it) => ({ itemId: it.id, rate: rates[it.id]?.rate || null, remarks: rates[it.id]?.remarks || "" }));
            const res = await apiFetch(`/api/fb/vendor/quotes/${quoteId}/respond`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ responses, submit }),
            });
            if (!res.ok) throw new Error();
            toast({ title: submit ? "Quote submitted" : "Draft saved" });
            load();
        } catch {
            toast({ title: "Error", description: "Failed to save", variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    if (!quote) return <p className="text-sm text-muted-foreground p-6">Loading...</p>;

    return (
        <Card className="tg-card tg-animate-in">
            <CardHeader className="flex flex-row items-start justify-between border-b pb-4">
                <div>
                    <CardTitle className="text-xl">{quote.title}</CardTitle>
                    <CardDescription>{quote.description}</CardDescription>
                </div>
                <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="w-4 h-4 mr-1" /> Back</Button>
            </CardHeader>
            <CardContent className="pt-6 space-y-4">
                <div className="overflow-x-auto border rounded-md">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Item</TableHead>
                                <TableHead>Spec</TableHead>
                                <TableHead>UOM</TableHead>
                                <TableHead>Qty</TableHead>
                                <TableHead>Your Rate</TableHead>
                                <TableHead>Remarks</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {items.map((it) => (
                                <TableRow key={it.id}>
                                    <TableCell className="font-medium">{it.item_name}</TableCell>
                                    <TableCell className="text-sm text-muted-foreground">{it.description || it.spec || "—"}</TableCell>
                                    <TableCell>{it.uom || "—"}</TableCell>
                                    <TableCell>{it.quantity}</TableCell>
                                    <TableCell className="min-w-[120px]">
                                        <Input
                                            type="number"
                                            value={rates[it.id]?.rate ?? ""}
                                            onChange={(e) => setRate(it.id, { rate: e.target.value })}
                                            onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                            disabled={isSubmitted}
                                            placeholder="Rate"
                                        />
                                    </TableCell>
                                    <TableCell className="min-w-[140px]">
                                        <Input
                                            value={rates[it.id]?.remarks ?? ""}
                                            onChange={(e) => setRate(it.id, { remarks: e.target.value })}
                                            disabled={isSubmitted}
                                            placeholder="Optional"
                                        />
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
                {!isSubmitted ? (
                    <div className="flex justify-end gap-2">
                        <Button variant="outline" disabled={saving} onClick={() => save(false)}><Save className="w-4 h-4 mr-2" /> Save Draft</Button>
                        <Button disabled={saving} onClick={() => save(true)}><Send className="w-4 h-4 mr-2" /> Submit Quote</Button>
                    </div>
                ) : (
                    <Badge>Submitted</Badge>
                )}
            </CardContent>
        </Card>
    );
}

const STATUS_STYLE: Record<string, string> = {
    "Draft": "bg-slate-100 text-slate-700 [&>i]:bg-slate-500",
    "Pending approval": "bg-amber-50 text-amber-800 [&>i]:bg-amber-500",
    "Approved": "bg-green-100 text-green-800 [&>i]:bg-green-600",
    "Rejected": "bg-red-50 text-red-700 [&>i]:bg-red-500",
    "Partly approved": "bg-violet-100 text-violet-700 [&>i]:bg-violet-500",
    "No change": "bg-slate-100 text-slate-600 [&>i]:bg-slate-400",
    "Sent": "bg-blue-50 text-blue-700 [&>i]:bg-blue-500",
    "Viewed": "bg-sky-50 text-sky-700 [&>i]:bg-sky-500",
    "Submitted": "bg-emerald-50 text-emerald-700 [&>i]:bg-emerald-500",
};

const INTER = { fontFamily: "'Inter', sans-serif" };
const FIELD = "h-9 rounded-lg border border-slate-200 bg-white shadow-none";
// One column template for every row, so they line up without a header row.
const ROW_GRID = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 xl:grid-cols-[210px_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_144px] xl:gap-x-4";

export default function SupplierQuoteFill() {
    const [quotes, setQuotes] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [activeId, setActiveId] = useState<string | null>(null);
    // Quotes the vendor creates and sends to the admin for approval
    const { toast } = useToast();
    const { user } = useAuth();
    const canCreate = user?.role === "supplier";
    const [myQuotes, setMyQuotes] = useState<any[]>([]);
    const [dialog, setDialog] = useState<{ quote: any | null; cloneFrom?: any } | null>(null);
    const [search, setSearch] = useState("");
    const [statusFilter, setStatusFilter] = useState("all");
    const [sortBy, setSortBy] = useState("newest");
    const [cloningId, setCloningId] = useState<string | null>(null);

    const loadMine = () => {
        vqApi("/api/vendor-quotes")
            .then((d) => setMyQuotes(d.quotes))
            .catch((e) => toast({ title: "Couldn't load your quotes", description: e.message, variant: "destructive" }));
    };
    useEffect(() => { if (canCreate) loadMine(); }, [canCreate]);

    const removeDraft = async (id: string) => {
        if (!window.confirm("Delete this draft quote?")) return;
        await vqApi(`/api/vendor-quotes/${id}`, "DELETE")
            .catch((e) => toast({ title: "Couldn't delete", description: e.message, variant: "destructive" }));
        loadMine();
    };

    const loadReceived = () =>
        apiFetch("/api/fb/vendor/quotes").then((r) => r.json()).then((d) => setQuotes(d.quotes || [])).catch(() => { }).finally(() => setLoading(false));
    useEffect(() => { loadReceived(); }, []);

    const cloneReceived = async (id: string) => {
        setCloningId(id);
        try {
            const detail = await vqApi(`/api/fb/vendor/quotes/${id}`);
            setDialog({ quote: null, cloneFrom: cloneFromReceivedQuote(detail) });
            loadReceived(); // opening a quote can move it from Sent to Viewed
        } catch (e: any) {
            toast({ title: "Couldn't clone", description: e.message, variant: "destructive" });
        } finally {
            setCloningId(null);
        }
    };

    // Both kinds of quote in one shape for the listing.
    const rows = [
        ...myQuotes.map((q) => ({
            id: q.id as string,
            number: q.quote_number as string,
            title: (q.title || "") as string,
            status: (STATUS_LABEL[q.overall_status] || q.overall_status) as string,
            time: new Date(q.submitted_at || q.updated_at || q.created_at || 0).getTime(),
            action: q.status === "draft" ? "Edit / Submit" : q.overall_status === "rejected" ? "Resubmit" : "View",
            ActionIcon: q.status === "draft" || q.overall_status === "rejected" ? Pencil : ExternalLink,
            reason: Array.from(new Set((q.items || []).filter((i: any) => i.decision === "rejected" && i.reject_reason).map((i: any) => i.reject_reason))).join("; "),
            itemCount: (q.items?.length ?? 0) as number,
            pending: q.status === "draft" ? 0 : (q.items || []).filter((i: any) => i.decision === "pending").length as number,
            open: () => setDialog({ quote: q }),
            clone: () => setDialog({ quote: null, cloneFrom: cloneFromOwnQuote(q) }),
            remove: q.status === "draft" ? () => removeDraft(q.id) : undefined,
        })),
        ...quotes.map((q) => ({
            id: q.id as string,
            number: q.quote_number as string,
            title: (q.title || "") as string,
            status: (q.my_status || "") as string,
            time: new Date(q.sent_at || q.created_at || 0).getTime(),
            action: q.my_status === "Submitted" ? "View" : "Fill Rates",
            ActionIcon: q.my_status === "Submitted" ? ExternalLink : Pencil,
            itemCount: q.item_count == null ? null : Number(q.item_count),
            pending: 0,
            open: () => setActiveId(q.id),
            clone: () => cloneReceived(q.id),
            remove: undefined as (() => void) | undefined,
        })),
    ];
    const statuses = Array.from(new Set(rows.map((r) => r.status).filter(Boolean)));
    // A status can disappear (e.g. the last draft is deleted); fall back to "all".
    const activeStatus = statuses.includes(statusFilter) ? statusFilter : "all";
    const term = search.trim().toLowerCase();
    const visible = rows
        .filter((r) => (activeStatus === "all" || r.status === activeStatus) && (!term || `${r.number} ${r.title}`.toLowerCase().includes(term)))
        .sort((a, b) =>
            sortBy === "oldest" ? a.time - b.time
                : sortBy === "title-asc" ? a.title.localeCompare(b.title)
                    : sortBy === "title-desc" ? b.title.localeCompare(a.title)
                        : sortBy === "status" ? a.status.localeCompare(b.status) || b.time - a.time
                            : b.time - a.time);

    return (
        <SupplierLayout>
            <div className={`w-full space-y-3 p-3 text-[#0f1f3d] md:p-4 tg-page`} style={INTER}>
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 shadow-sm ring-1 ring-blue-100">
                            <ReceiptText className="h-5 w-5" />
                        </div>
                        <div className="min-w-0">
                            <h1 className="text-xl font-bold leading-tight tracking-tight" style={INTER}>Quotes</h1>
                            <p className="text-sm text-slate-500">Quotes sent to you — fill in your rates and submit.</p>
                        </div>
                    </div>
                    {canCreate && !activeId && (
                        <Button onClick={() => setDialog({ quote: null })} className="h-9 gap-2 rounded-lg bg-blue-600 px-4 font-semibold text-white shadow-md shadow-blue-600/20 hover:bg-blue-700">
                            <Plus className="h-4 w-4" /> New Quote
                        </Button>
                    )}
                </div>
                <VendorQuoteDialog open={!!dialog} onOpenChange={(o) => { if (!o) setDialog(null); }} quote={dialog?.quote ?? null} cloneFrom={dialog?.cloneFrom ?? null} onCreated={loadMine} />

                {activeId ? (
                    <QuoteFillView quoteId={activeId} onBack={() => setActiveId(null)} />
                ) : (
                    <>
                        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-2 shadow-sm">
                            <div className="relative w-full sm:w-auto sm:min-w-[280px] sm:flex-1">
                                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                                <input
                                    type="text"
                                    value={search}
                                    onChange={(e) => setSearch(e.target.value)}
                                    placeholder="Search by quote number or title..."
                                    aria-label="Search quotes"
                                    className={`${FIELD} w-full pl-10 pr-3 text-sm placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-300`}
                                />
                            </div>
                            <div className="flex w-full items-center gap-2.5 sm:w-auto">
                                <span className="w-14 text-sm font-medium text-slate-600 sm:w-auto">Status:</span>
                                <Select value={activeStatus} onValueChange={setStatusFilter}>
                                    <SelectTrigger aria-label="Filter by status" className={`${FIELD} flex-1 text-sm font-semibold sm:w-[170px] sm:flex-none`}><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="all">All Statuses</SelectItem>
                                        {statuses.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="flex w-full items-center gap-2.5 sm:w-auto">
                                <span className="flex w-14 items-center gap-1.5 text-sm font-medium text-slate-600 sm:w-auto"><ArrowUpDown className="h-4 w-4 text-slate-500" /> Sort:</span>
                                <Select value={sortBy} onValueChange={setSortBy}>
                                    <SelectTrigger aria-label="Sort quotes" className={`${FIELD} flex-1 text-sm font-semibold sm:w-[160px] sm:flex-none`}><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="newest">Newest first</SelectItem>
                                        <SelectItem value="oldest">Oldest first</SelectItem>
                                        <SelectItem value="title-asc">Title (A-Z)</SelectItem>
                                        <SelectItem value="title-desc">Title (Z-A)</SelectItem>
                                        <SelectItem value="status">Status</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        {loading ? (
                            <div className="py-10 text-center italic text-muted-foreground">Loading...</div>
                        ) : visible.length === 0 ? (
                            <div className="rounded-2xl border border-dashed border-slate-300 bg-white py-10 text-center text-muted-foreground">
                                {rows.length === 0 ? "No quotes yet." : "No matching quotes found."}
                            </div>
                        ) : (
                            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                                {/* Small column headings, only where the rows are laid out in columns. */}
                                <div aria-hidden="true" className={`${ROW_GRID} !hidden border-b border-slate-100 bg-slate-50/70 px-5 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500 xl:!grid`}>
                                    <span className="pl-12">Quote #</span>
                                    <span>Title</span>
                                    <span>Items</span>
                                    <span>Status</span>
                                    <span className="text-right">Actions</span>
                                </div>
                                <ul>
                                    {visible.map((r) => (
                                        <li key={r.id} className={`${ROW_GRID} min-h-[52px] border-b border-slate-100 px-4 py-2 transition-colors last:border-b-0 hover:bg-slate-50/70 md:px-5`}>
                                            <div className="flex min-w-0 items-center gap-3">
                                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600"><FileText className="h-4 w-4" /></span>
                                                <span className="truncate text-[13px] font-semibold tabular-nums text-slate-600" title={r.number}>{r.number}</span>
                                            </div>
                                            <div className="col-span-2 row-start-2 min-w-0 md:col-span-1 xl:row-start-auto">
                                                <p className="line-clamp-2 break-words text-[15px] font-bold leading-snug" title={r.title}>{r.title}</p>
                                                {"reason" in r && r.reason && (
                                                    <p className="line-clamp-2 break-words text-xs text-red-700" title={r.reason}>Rejected: {r.reason}</p>
                                                )}
                                                {/* Below desktop width there is no Items column, so the count sits here. */}
                                                {r.itemCount !== null && (
                                                    <p className="text-sm text-slate-500 xl:hidden">
                                                        {r.itemCount} {r.itemCount === 1 ? "item" : "items"}
                                                        {r.pending > 0 && ` · ${r.pending} pending`}
                                                    </p>
                                                )}
                                            </div>
                                            <p className="hidden text-sm font-medium text-slate-700 xl:block">
                                                {r.itemCount === null ? "—" : `${r.itemCount} ${r.itemCount === 1 ? "item" : "items"}`}
                                                {r.pending > 0 && <span className="text-amber-700"> · {r.pending} pending</span>}
                                            </p>
                                            <div className="col-start-2 row-start-1 justify-self-end xl:col-start-auto xl:row-start-auto xl:justify-self-start">
                                                <span className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-semibold ${STATUS_STYLE[r.status] || STATUS_STYLE.Draft}`}>
                                                    <i className="h-1.5 w-1.5 rounded-full" />{r.status}
                                                </span>
                                            </div>
                                            <div className="col-span-2 flex items-center justify-end gap-2 md:col-span-1">
                                                <Button variant="outline" onClick={r.open} className="h-8 w-[104px] gap-1.5 rounded-lg border-slate-300 bg-white px-2 text-[13px] font-semibold text-slate-800 shadow-none hover:bg-slate-50">
                                                    <r.ActionIcon className="h-4 w-4" /> {r.action}
                                                </Button>
                                                {canCreate ? (
                                                    <DropdownMenu>
                                                        <DropdownMenuTrigger asChild>
                                                            <Button variant="outline" size="icon" disabled={cloningId === r.id} aria-label={`More actions for ${r.number}`} title="More actions" className="h-8 w-8 shrink-0 rounded-lg border-slate-200 bg-white text-slate-600 shadow-none hover:bg-slate-50">
                                                                {cloningId === r.id ? <RefreshCw className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
                                                            </Button>
                                                        </DropdownMenuTrigger>
                                                        <DropdownMenuContent align="end" className="w-44" style={INTER}>
                                                            <DropdownMenuItem onSelect={r.clone} className="cursor-pointer">
                                                                <Copy className="mr-2 h-4 w-4" /> Clone
                                                            </DropdownMenuItem>
                                                            {r.remove && (
                                                                <>
                                                                    <DropdownMenuSeparator />
                                                                    <DropdownMenuItem onSelect={r.remove} className="cursor-pointer text-red-600 focus:bg-red-50 focus:text-red-600">
                                                                        <Trash2 className="mr-2 h-4 w-4" /> Delete draft
                                                                    </DropdownMenuItem>
                                                                </>
                                                            )}
                                                        </DropdownMenuContent>
                                                    </DropdownMenu>
                                                ) : <span className="w-9" />}
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </>
                )}
            </div>
        </SupplierLayout>
    );
}