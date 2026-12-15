import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Loader2, TrendingUp, AlertTriangle, Wallet, PiggyBank } from "lucide-react";
import apiFetch from "@/lib/api";
import { cleanReason } from "@/lib/poChanges";

interface Props {
    open: boolean;
    onOpenChange: (o: boolean) => void;
    projectId: string | null;
    projectName?: string;
}

const inr = (v: any) =>
    "₹" + Number(v ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: any) => Number(v ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const when = (v: any) => (v ? new Date(v).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "-");

const LINE_STATUS: Record<string, { label: string; cls: string }> = {
    over: { label: "Over budget", cls: "bg-red-50 text-red-700 border-red-200" },
    under: { label: "Under budget", cls: "bg-green-50 text-green-700 border-green-200" },
    on_budget: { label: "On budget", cls: "bg-slate-50 text-slate-700 border-slate-200" },
    not_ordered: { label: "Not ordered yet", cls: "bg-blue-50 text-blue-700 border-blue-200" },
    unbudgeted: { label: "Not in budget", cls: "bg-orange-50 text-orange-700 border-orange-200" },
};

const ACTION: Record<string, { label: string; cls: string }> = {
    po_generated: { label: "PO generated", cls: "bg-blue-50 text-blue-700 border-blue-200" },
    budget_set: { label: "Budget set", cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
    po_created: { label: "PO created", cls: "bg-blue-50 text-blue-700 border-blue-200" },
    po_merged: { label: "PO merged", cls: "bg-blue-50 text-blue-700 border-blue-200" },
    items_merged_out: { label: "Items merged out", cls: "bg-slate-50 text-slate-700 border-slate-200" },
    po_revised: { label: "PO revised", cls: "bg-violet-50 text-violet-700 border-violet-200" },
    po_deleted: { label: "PO deleted", cls: "bg-red-50 text-red-700 border-red-200" },
    status_changed: { label: "Status changed", cls: "bg-cyan-50 text-cyan-700 border-cyan-200" },
    item_added: { label: "Item added", cls: "bg-green-50 text-green-700 border-green-200" },
    item_removed: { label: "Item removed", cls: "bg-red-50 text-red-700 border-red-200" },
    qty_increased: { label: "Qty increased", cls: "bg-amber-50 text-amber-700 border-amber-200" },
    qty_decreased: { label: "Qty decreased", cls: "bg-blue-50 text-blue-700 border-blue-200" },
    rate_changed: { label: "Rate changed", cls: "bg-purple-50 text-purple-700 border-purple-200" },
    field_changed: { label: "Edited", cls: "bg-slate-50 text-slate-700 border-slate-200" },
    zoho_sync: { label: "Zoho sync", cls: "bg-orange-50 text-orange-700 border-orange-200" },
    po_action: { label: "Action", cls: "bg-slate-50 text-slate-700 border-slate-200" },
};

export function PoBudgetDialog({ open, onOpenChange, projectId, projectName }: Props) {
    const [versions, setVersions] = useState<any[]>([]);
    const [versionId, setVersionId] = useState("");
    const [report, setReport] = useState<any | null>(null);
    const [loadingVersions, setLoadingVersions] = useState(false);
    const [loadingReport, setLoadingReport] = useState(false);
    const [error, setError] = useState("");
    const [overOnly, setOverOnly] = useState(false);
    const [itemSearch, setItemSearch] = useState("");

    const [activity, setActivity] = useState<any[]>([]);
    const [loadingActivity, setLoadingActivity] = useState(false);
    const [activityError, setActivityError] = useState("");
    const [search, setSearch] = useState("");
    const [actionFilter, setActionFilter] = useState("all");

    // versions of the project that have POs
    useEffect(() => {
        if (!open || !projectId) return;
        setLoadingVersions(true);
        setError("");
        apiFetch(`/api/po-budget/versions?projectId=${encodeURIComponent(projectId)}`)
            .then(async (r) => {
                const d = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(d.message || "Failed to load versions");
                const list = d.versions || [];
                setVersions(list);
                setVersionId((cur) => (cur && list.some((v: any) => v.version_id === cur) ? cur : list[0]?.version_id || ""));
            })
            .catch((e) => setError(e.message || "Failed to load versions"))
            .finally(() => setLoadingVersions(false));
    }, [open, projectId]);

    // budget report
    useEffect(() => {
        if (!open || !projectId || !versionId) {
            setReport(null);
            return;
        }
        setLoadingReport(true);
        setError("");
        apiFetch(`/api/po-budget?projectId=${encodeURIComponent(projectId)}&versionId=${encodeURIComponent(versionId)}`)
            .then(async (r) => {
                const d = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(d.message || "Failed to load budget");
                setReport(d.report || null);
            })
            .catch((e) => setError(e.message || "Failed to load budget"))
            .finally(() => setLoadingReport(false));
    }, [open, projectId, versionId]);

    // activity
    useEffect(() => {
        if (!open || !projectId) return;
        setLoadingActivity(true);
        setActivityError("");
        apiFetch(`/api/po-activity?projectId=${encodeURIComponent(projectId)}`)
            .then(async (r) => {
                const d = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(d.message || "Failed to load activity");
                setActivity(d.activity || []);
            })
            .catch((e) => setActivityError(e.message || "Failed to load activity"))
            .finally(() => setLoadingActivity(false));
    }, [open, projectId]);

    const s = report?.summary;
    const pct = s?.utilisationPct ?? 0;
    const barColor = pct > 100 ? "bg-red-500" : pct >= 90 ? "bg-amber-500" : "bg-green-500";
    const lines = useMemo(
        () => {
            const q = itemSearch.trim().toLowerCase();
            return (report?.lines || [])
                .filter((l: any) => !overOnly || l.status === "over" || l.status === "unbudgeted")
                .filter((l: any) => !q || [l.item, l.description, l.vendor].some((v: any) => String(v || "").toLowerCase().includes(q)));
        },
        [report, overOnly, itemSearch]
    );
    const visiblePos = useMemo(() => {
        const q = itemSearch.trim().toLowerCase();
        return (report?.pos || []).filter(
            (p: any) => !q || [p.poNumber, p.vendor, p.status].some((v: any) => String(v || "").toLowerCase().includes(q))
        );
    }, [report, itemSearch]);

    const filteredActivity = useMemo(() => {
        const q = search.trim().toLowerCase();
        return activity.filter((a) => {
            if (actionFilter !== "all" && a.action !== actionFilter) return false;
            if (!q) return true;
            return [a.po_number, a.actor_name, a.item_name, a.summary, a.reason, a.field, a.vendor_name]
                .some((v) => String(v ?? "").toLowerCase().includes(q));
        });
    }, [activity, search, actionFilter]);

    const actionsPresent = useMemo(() => Array.from(new Set<string>(activity.map((a) => a.action))), [activity]);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-6xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Wallet className="h-5 w-5 text-blue-600" />
                        PO Budget &amp; Activity{projectName ? ` - ${projectName}` : ""}
                    </DialogTitle>
                    <DialogDescription>
                        The budget is what the BOQ version generated. Utilised is what the live POs of that version commit today.
                    </DialogDescription>
                </DialogHeader>

                <Tabs defaultValue="budget">
                    <TabsList>
                        <TabsTrigger value="budget">Budget vs Utilisation</TabsTrigger>
                        <TabsTrigger value="activity">Activity Log</TabsTrigger>
                    </TabsList>

                    {/* ------------------------------------------------------ BUDGET */}
                    <TabsContent value="budget" className="space-y-4 pt-2">
                        {loadingVersions ? (
                            <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-blue-600" /></div>
                        ) : versions.length === 0 ? (
                            <p className="text-sm text-muted-foreground py-8 text-center">
                                No purchase orders have been generated from a BOQ version for this project yet, so there is no budget to track.
                            </p>
                        ) : (
                            <>
                                <div className="flex flex-wrap items-center gap-3">
                                    <Label className="text-sm">BOQ version</Label>
                                    <Select value={versionId} onValueChange={setVersionId}>
                                        <SelectTrigger className="w-56 h-9"><SelectValue placeholder="Select version" /></SelectTrigger>
                                        <SelectContent>
                                            {versions.map((v) => (
                                                <SelectItem key={v.version_id} value={v.version_id}>
                                                    {v.version_number ? `V${v.version_number}` : "Version"} · {v.po_count} PO(s)
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                    {report?.snapshot && (
                                        <span className="text-xs text-muted-foreground">
                                            {report.snapshot.source === "generated"
                                                ? `Budget set ${when(report.snapshot.createdAt)}${report.snapshot.createdBy ? ` by ${report.snapshot.createdBy}` : ""}${report.snapshot.generation > 1 ? ` (regenerated ${report.snapshot.generation - 1}×)` : ""}`
                                                : "Budget rebuilt from the original PO quantities (generated before tracking was enabled)"}
                                        </span>
                                    )}
                                </div>

                                {error && <p className="text-sm text-red-600">{error}</p>}
                                {loadingReport && <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-blue-600" /></div>}

                                {!loadingReport && report && s && (
                                    <>
                                        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                                            <div className="rounded-lg border p-3">
                                                <div className="text-xs text-muted-foreground">Budget</div>
                                                <div className="text-xl font-semibold">{inr(s.totalBudget)}</div>
                                                {s.totalBudgetWithTax != null && <div className="text-xs text-muted-foreground">Incl. GST: {inr(s.totalBudgetWithTax)}</div>}
                                            </div>
                                            <div className="rounded-lg border p-3">
                                                <div className="text-xs text-muted-foreground">Utilised (live POs)</div>
                                                <div className="text-xl font-semibold">{inr(s.committed)}</div>
                                                {s.committedWithTax != null && <div className="text-xs text-muted-foreground">Incl. GST: {inr(s.committedWithTax)}</div>}
                                                <div className="text-xs text-muted-foreground">{s.utilisationPct != null ? `${s.utilisationPct}% of budget` : "-"}</div>
                                            </div>
                                            <div className={`rounded-lg border p-3 ${s.overBudget ? "border-red-300 bg-red-50" : ""}`}>
                                                <div className="text-xs text-muted-foreground">{s.overBudget ? "Over budget by" : "Remaining"}</div>
                                                <div className={`text-xl font-semibold ${s.overBudget ? "text-red-700" : "text-green-700"}`}>
                                                    {inr(Math.abs(s.remaining))}
                                                </div>
                                            </div>
                                            <div className="rounded-lg border p-3">
                                                <div className="text-xs text-muted-foreground flex items-center gap-1">
                                                    <TrendingUp className="h-3 w-3" /> Line overage / savings
                                                </div>
                                                <div className="text-sm"><span className="text-red-700 font-semibold">+{inr(s.overage)}</span> over on {s.overageLineCount} item(s)</div>
                                                <div className="text-sm"><span className="text-green-700 font-semibold">-{inr(s.savings)}</span> saved elsewhere</div>
                                            </div>
                                        </div>

                                        <div>
                                            <div className="h-3 w-full rounded-full bg-slate-100 overflow-hidden">
                                                <div className={`h-full ${barColor}`} style={{ width: `${Math.min(100, pct)}%` }} />
                                            </div>
                                            {s.overBudget && (
                                                <p className="mt-2 text-sm text-red-700 flex items-center gap-1">
                                                    <AlertTriangle className="h-4 w-4" />
                                                    Overage on items: {inr(s.qtyOverage)} from buying more quantity, {inr(s.rateOverage)} from paying a higher rate.
                                                </p>
                                            )}
                                            {(s.deferredAmount > 0 || s.directPoAmount > 0) && (
                                                <p className="mt-1 text-xs text-muted-foreground flex items-center gap-1">
                                                    <PiggyBank className="h-3.5 w-3.5" />
                                                    {s.deferredAmount > 0 && <>Deferred (not counted above): {inr(s.deferredAmount)}. </>}
                                                    {s.directPoAmount > 0 && <>Includes {s.directPoCount} direct PO(s) not generated from the BOQ: {inr(s.directPoAmount)} (already counted above).</>}
                                                </p>
                                            )}
                                        </div>

                                        <Input
                                            value={itemSearch}
                                            onChange={(e) => setItemSearch(e.target.value)}
                                            placeholder="Search items, vendors or POs..."
                                            className="max-w-md"
                                        />

                                        <div className="flex items-center gap-2">
                                            <Checkbox id="over-only" checked={overOnly} onCheckedChange={(c) => setOverOnly(c === true)} />
                                            <Label htmlFor="over-only" className="text-sm cursor-pointer">Show only items over budget / not in budget</Label>
                                        </div>

                                        <div className="rounded-lg border overflow-x-auto">
                                            <Table>
                                                <TableHeader>
                                                    <TableRow>
                                                        <TableHead>Item</TableHead>
                                                        <TableHead>Vendor</TableHead>
                                                        <TableHead className="text-right">Budget qty</TableHead>
                                                        <TableHead className="text-right">Budget</TableHead>
                                                        <TableHead className="text-right">PO qty</TableHead>
                                                        <TableHead className="text-right">Utilised</TableHead>
                                                        <TableHead className="text-right">Variance</TableHead>
                                                        <TableHead>Status</TableHead>
                                                    </TableRow>
                                                </TableHeader>
                                                <TableBody>
                                                    {lines.length === 0 ? (
                                                        <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground py-6">Nothing to show.</TableCell></TableRow>
                                                    ) : lines.map((l: any) => {
                                                        const st = LINE_STATUS[l.status] || LINE_STATUS.on_budget;
                                                        return (
                                                            <TableRow key={l.key}>
                                                                <TableCell className="max-w-[260px]">
                                                                    <div className="font-medium truncate" title={l.item}>{l.item}</div>
                                                                    {l.description && <div className="text-xs text-muted-foreground truncate" title={l.description}>{l.description}</div>}
                                                                </TableCell>
                                                                <TableCell className="text-sm">{l.vendor || "-"}</TableCell>
                                                                <TableCell className="text-right">{qty(l.budgetQty)} {l.unit || ""}</TableCell>
                                                                <TableCell className="text-right">{inr(l.budgetAmount)}{l.budgetAmountWithTax != null && l.budgetAmountWithTax > 0 && <div className="text-[11px] text-muted-foreground">Incl. GST {inr(l.budgetAmountWithTax)}</div>}</TableCell>
                                                                <TableCell className={`text-right ${l.usedQty > l.budgetQty + 0.0005 ? "text-red-700 font-medium" : ""}`}>{qty(l.usedQty)}</TableCell>
                                                                <TableCell className="text-right">{inr(l.usedAmount)}{l.usedAmountWithTax != null && l.usedAmountWithTax > 0 && <div className="text-[11px] text-muted-foreground">Incl. GST {inr(l.usedAmountWithTax)}</div>}</TableCell>
                                                                <TableCell className={`text-right font-medium ${l.variance > 0.5 ? "text-red-700" : l.variance < -0.5 && l.status !== "not_ordered" ? "text-green-700" : ""}`}>
                                                                    {l.status === "not_ordered" ? "-" : `${l.variance > 0 ? "+" : ""}${inr(l.variance)}`}
                                                                    {l.status === "over" && (Math.abs(l.qtyEffect) > 0.5 || Math.abs(l.rateEffect) > 0.5) && (
                                                                        <div className="text-[11px] font-normal text-muted-foreground">
                                                                            qty {l.qtyEffect >= 0 ? "+" : ""}{inr(l.qtyEffect)} · rate {l.rateEffect >= 0 ? "+" : ""}{inr(l.rateEffect)}
                                                                        </div>
                                                                    )}
                                                                </TableCell>
                                                                <TableCell><Badge variant="outline" className={st.cls}>{st.label}</Badge></TableCell>
                                                            </TableRow>
                                                        );
                                                    })}
                                                </TableBody>
                                            </Table>
                                        </div>

                                        <div>
                                            <h4 className="text-sm font-medium mb-2">Live POs counted in utilisation</h4>
                                            <div className="rounded-lg border overflow-x-auto">
                                                <Table>
                                                    <TableHeader>
                                                        <TableRow>
                                                            <TableHead>PO</TableHead>
                                                            <TableHead>Vendor</TableHead>
                                                            <TableHead>Status</TableHead>
                                                            <TableHead className="text-right">Items</TableHead>
                                                            <TableHead className="text-right">Amount</TableHead>
                                                        </TableRow>
                                                    </TableHeader>
                                                    <TableBody>
                                                        {visiblePos.map((p: any) => (
                                                            <TableRow key={p.id}>
                                                                <TableCell className="font-medium">
                                                                    {p.poNumber}
                                                                    {p.isDirect && <Badge variant="outline" className="ml-2 border-amber-400 bg-amber-50 text-amber-800 text-[10px] px-1.5 py-0">Direct PO</Badge>}
                                                                    {p.isDirect && p.directReason && <div className="text-[11px] font-normal text-amber-800 max-w-[260px] truncate" title={p.directReason}>Reason: {p.directReason}</div>}
                                                                </TableCell>
                                                                <TableCell>{p.vendor || "-"}</TableCell>
                                                                <TableCell><Badge variant="outline" className="capitalize">{String(p.status || "").replace(/_/g, " ")}</Badge></TableCell>
                                                                <TableCell className="text-right">{p.itemCount}</TableCell>
                                                                <TableCell className="text-right">{inr(p.amount)}{p.amountWithTax != null && <div className="text-[11px] text-muted-foreground">Incl. GST {inr(p.amountWithTax)}</div>}</TableCell>
                                                            </TableRow>
                                                        ))}
                                                    </TableBody>
                                                </Table>
                                            </div>
                                            <p className="text-xs text-muted-foreground mt-2">
                                                Amounts are before tax, the same basis the PO was generated on. Revised (superseded) and rejected POs are not counted.
                                            </p>
                                        </div>
                                    </>
                                )}
                                {!loadingReport && !report && !error && (
                                    <p className="text-sm text-muted-foreground py-6 text-center">No budget found for this version.</p>
                                )}
                            </>
                        )}
                    </TabsContent>

                    {/* ---------------------------------------------------- ACTIVITY */}
                    <TabsContent value="activity" className="space-y-3 pt-2">
                        <div className="flex flex-wrap items-center gap-2">
                            <Input
                                placeholder="Search user, PO, item, reason..."
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                className="h-9 w-72"
                            />
                            <Select value={actionFilter} onValueChange={setActionFilter}>
                                <SelectTrigger className="w-48 h-9"><SelectValue placeholder="All actions" /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">All actions</SelectItem>
                                    {actionsPresent.map((a) => (
                                        <SelectItem key={a} value={a}>{ACTION[a]?.label || a}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            <span className="text-xs text-muted-foreground">{filteredActivity.length} entr{filteredActivity.length === 1 ? "y" : "ies"}</span>
                        </div>
                        {activityError && <p className="text-sm text-red-600">{activityError}</p>}
                        {loadingActivity ? (
                            <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-blue-600" /></div>
                        ) : filteredActivity.length === 0 ? (
                            <p className="text-sm text-muted-foreground py-8 text-center">
                                No activity recorded yet. From now on, every PO generation, edit, revision, status change and deletion in this project is logged here.
                            </p>
                        ) : (
                            <div className="rounded-lg border overflow-x-auto">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>When</TableHead>
                                            <TableHead>Who</TableHead>
                                            <TableHead>PO</TableHead>
                                            <TableHead>Action</TableHead>
                                            <TableHead>What changed</TableHead>
                                            <TableHead className="text-right">Amount impact</TableHead>
                                            <TableHead>Reason</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {filteredActivity.map((a) => {
                                            const meta = ACTION[a.action] || { label: a.action, cls: "bg-slate-50 text-slate-700 border-slate-200" };
                                            const impact = a.amount_impact != null ? Number(a.amount_impact) : null;
                                            return (
                                                <TableRow key={a.id}>
                                                    <TableCell className="whitespace-nowrap text-xs">{when(a.created_at)}</TableCell>
                                                    <TableCell>
                                                        <div className="text-sm font-medium">{a.actor_name || "-"}</div>
                                                        {a.actor_role && <div className="text-[11px] text-muted-foreground capitalize">{String(a.actor_role).replace(/_/g, " ")}</div>}
                                                    </TableCell>
                                                    <TableCell className="text-sm">
                                                        {a.po_number || "-"}
                                                        {a.vendor_name && <div className="text-[11px] text-muted-foreground">{a.vendor_name}</div>}
                                                    </TableCell>
                                                    <TableCell><Badge variant="outline" className={meta.cls}>{meta.label}</Badge></TableCell>
                                                    <TableCell className="text-sm max-w-[340px]">
                                                        {a.summary}
                                                        {a.old_value != null && a.new_value != null && !a.summary?.includes("→") && !/ from .* to /.test(a.summary || "") && (
                                                            <div className="text-xs text-muted-foreground">{a.old_value} → {a.new_value}</div>
                                                        )}
                                                    </TableCell>
                                                    <TableCell className={`text-right text-sm whitespace-nowrap ${impact != null && impact > 0 ? "text-red-700" : impact != null && impact < 0 ? "text-green-700" : ""}`}>
                                                        {impact == null || impact === 0 ? "-" : `${impact > 0 ? "+" : ""}${inr(impact)}`}
                                                    </TableCell>
                                                    <TableCell className="text-xs max-w-[220px] whitespace-pre-line">{cleanReason(a.reason) || "-"}</TableCell>
                                                </TableRow>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                            </div>
                        )}
                    </TabsContent>
                </Tabs>
            </DialogContent>
        </Dialog>
    );
}

export default PoBudgetDialog;