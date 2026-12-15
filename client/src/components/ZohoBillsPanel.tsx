import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Check, ChevronDown, Info, Loader2, X, RefreshCw, Search, Link2, Trash2 } from "lucide-react";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth-context";

/**
 * Bills tab of the Purchase Orders page. Read-only view of vendor Bills pulled from
 * Zoho Books by the server (/api/zoho-books/bills/*). No Zoho token or secret is ever
 * available to this component - it only talks to our own API.
 */

type ProjectLite = { id: string; name: string };

type BillRow = {
    id: string;
    billNumber: string | null;
    vendorName: string | null;
    poNumber: string;
    billDate: string | null;
    billAmount: number;
    taxAmount: number;
    totalAmount: number;
    paidAmount: number;
    outstandingAmount: number;
    status: string;
    countsAsBilled: boolean;
    projectName: string;
    unassigned: boolean;
    poAllocated?: { total: number; tax: number; paid: number; outstanding: number };
};

type Totals = {
    approved_po_amount: number;
    actual_billed_amount: number;
    paid_amount: number;
    outstanding_amount: number;
    unbilled_po_balance: number;
    over_billed: number;
    billed_without_po: number;
    bill_count: number;
};
type ProjectFin = Totals & { project_id: string | null; project_name: string; po_count: number };

const inr = (n: number | null | undefined) =>
    `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d: string | null | undefined) => {
    if (!d) return "—";
    const dt = new Date(d);
    return Number.isNaN(dt.getTime()) ? String(d) : dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};

const STATUS_STYLE: Record<string, string> = {
    paid: "bg-emerald-100 text-emerald-700 border-emerald-200",
    partially_paid: "bg-amber-100 text-amber-700 border-amber-200",
    open: "bg-blue-100 text-blue-700 border-blue-200",
    overdue: "bg-rose-100 text-rose-700 border-rose-200",
    draft: "bg-slate-100 text-slate-600 border-slate-200",
    void: "bg-slate-200 text-slate-500 border-slate-300 line-through",
};
const statusLabel = (s: string) => (s || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

function StatusBadge({ status, counts }: { status: string; counts?: boolean }) {
    return (
        <Badge variant="outline" className={STATUS_STYLE[status] || "bg-slate-100 text-slate-600"} title={counts === false ? "Not counted in billed totals" : undefined}>
            {statusLabel(status)}
        </Badge>
    );
}

/** Searchable project picker with a fixed-height, scrollable list (no dependency on the Select popper). */
function ProjectPicker({ value, onChange, projects, className = "", allowAll = true, placeholder = "All projects" }: {
    value: string; onChange: (v: string) => void; projects: ProjectLite[]; className?: string; allowAll?: boolean; placeholder?: string;
}) {
    const [open, setOpen] = useState(false);
    const [q, setQ] = useState("");
    const box = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!open) return;
        setQ("");
        setTimeout(() => searchRef.current?.focus(), 0);
        const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
        document.addEventListener("mousedown", onDown);
        return () => document.removeEventListener("mousedown", onDown);
    }, [open]);

    const needle = q.trim().toLowerCase();
    const list = useMemo(
        () => (needle ? projects.filter((p) => p.name.toLowerCase().includes(needle)) : projects),
        [projects, needle]
    );
    const current = value === "all" ? "All projects" : projects.find((p) => p.id === value)?.name || placeholder;
    const pick = (v: string) => { onChange(v); setOpen(false); };

    return (
        <div ref={box} className={`relative ${className}`}>
            <Button type="button" variant="outline" className="h-9 w-full justify-between gap-2 font-normal" onClick={() => setOpen((o) => !o)} title={current}>
                <span className="truncate">{current}</span>
                <ChevronDown className="h-4 w-4 shrink-0 opacity-60" />
            </Button>
            {open && (
                <div className="absolute left-0 top-full z-50 mt-1 w-full min-w-[16rem] rounded-md border bg-popover text-popover-foreground shadow-lg">
                    <div className="relative border-b p-2">
                        <Search className="pointer-events-none absolute left-4 top-4 h-4 w-4 text-muted-foreground" />
                        <Input
                            ref={searchRef}
                            value={q}
                            onChange={(e) => setQ(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Escape") setOpen(false);
                                if (e.key === "Enter" && list.length > 0) pick(list[0].id);
                            }}
                            placeholder="Search projects…"
                            className="h-8 pl-8"
                        />
                    </div>
                    <div className="max-h-64 overflow-y-auto overscroll-contain py-1" role="listbox">
                        {allowAll && !needle && (
                            <button type="button" role="option" aria-selected={value === "all"} onClick={() => pick("all")}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted">
                                <Check className={`h-4 w-4 shrink-0 ${value === "all" ? "opacity-100" : "opacity-0"}`} />
                                All projects
                            </button>
                        )}
                        {list.slice(0, 150).map((p) => (
                            <button key={p.id} type="button" role="option" aria-selected={value === p.id} onClick={() => pick(p.id)}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted">
                                <Check className={`h-4 w-4 shrink-0 ${value === p.id ? "opacity-100" : "opacity-0"}`} />
                                <span className="break-words">{p.name}</span>
                            </button>
                        ))}
                        {list.length > 150 && <div className="px-3 py-2 text-center text-xs text-muted-foreground">Showing 150 of {list.length} — type to narrow.</div>}
                        {list.length === 0 && <div className="px-3 py-4 text-center text-sm text-muted-foreground">No project matches “{q}”.</div>}
                    </div>
                </div>
            )}
        </div>
    );
}

async function readJson(res: Response) {
    try { return await res.json(); } catch { return {}; }
}

/**
 * Pass `poId` when the panel is shown inside ONE purchase order: only that PO's bills and totals are shown.
 * Pass `projectId` (or the older `initialProjectId`) to lock it to one project. With neither, it is the
 * global Bills tab with the project picker and project-wise table.
 */
export function ZohoBillsPanel({
    initialProjectId, projectId: projectIdProp, poId, poNumber, projects,
}: { initialProjectId?: string; projectId?: string; poId?: string; poNumber?: string; projects: ProjectLite[] }) {
    const { toast } = useToast();
    const { user } = useAuth();
    const role = (user as any)?.role as string | undefined;
    const canMap = role === "admin" || role === "software_team" || role === "finance_team";

    const forcedProject = projectIdProp || initialProjectId || "";
    const poMode = Boolean(poId);
    const scoped = poMode || Boolean(projectIdProp);
    const [projectId, setProjectId] = useState<string>(forcedProject !== "" ? forcedProject : "all");
    // The panel can stay mounted while the user opens a different PO / project: follow the new scope.
    useEffect(() => { setProjectId(forcedProject !== "" ? forcedProject : "all"); }, [forcedProject, poId]);
    const [status, setStatus] = useState("all");
    const [search, setSearch] = useState("");
    const [bills, setBills] = useState<BillRow[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [totals, setTotals] = useState<Totals | null>(null);
    const [perProject, setPerProject] = useState<ProjectFin[]>([]);
    const [sync, setSync] = useState<any>(null);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [showMapping, setShowMapping] = useState(false);
    const [fromDate, setFromDate] = useState("");
    const [includeUnlinked, setIncludeUnlinked] = useState(false);
    const [showInfo, setShowInfo] = useState(false);
    const infoBox = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!showInfo) return;
        const onDown = (e: MouseEvent) => { if (infoBox.current && !infoBox.current.contains(e.target as Node)) setShowInfo(false); };
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setShowInfo(false); };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
    }, [showInfo]);
    const optionsInit = useRef(false);
    const wasRunning = useRef(false);

    const loadData = useCallback(async () => {
        setLoading(true);
        try {
            const qs = new URLSearchParams({ limit: "300" });
            if (poId) qs.set("poId", poId);
            else if (projectId !== "all") qs.set("projectId", projectId);
            if (status !== "all") qs.set("status", status);
            if (search.trim()) qs.set("search", search.trim());
            const fq = new URLSearchParams();
            if (projectId !== "all") fq.set("projectId", projectId);
            const summaryUrl = poId
                ? `/api/zoho-books/bills/po-summary?poId=${encodeURIComponent(poId)}`
                : `/api/zoho-books/bills/project-summary?${fq.toString()}`;
            const [lr, sr] = await Promise.all([
                apiFetch(`/api/zoho-books/bills?${qs.toString()}`),
                apiFetch(summaryUrl),
            ]);
            if (lr.ok) {
                const d = await lr.json();
                setBills(d.bills || []);
                setTotal(d.total || 0);
            } else {
                const d = await readJson(lr);
                toast({ title: "Could not load bills", description: d?.message || `Error ${lr.status}`, variant: "destructive" });
            }
            if (sr.ok) {
                const d = await sr.json();
                if (poId) {
                    // One PO: build the five cards from that PO's own position.
                    const x = (d.pos || [])[0];
                    setTotals(x ? {
                        approved_po_amount: x.poTotal, actual_billed_amount: x.billed, paid_amount: x.paid,
                        outstanding_amount: x.outstanding, unbilled_po_balance: x.unbilledBalance,
                        over_billed: x.overBilled, billed_without_po: 0, bill_count: x.billCount,
                    } : null);
                    setPerProject([]);
                } else {
                    setTotals(d.totals || null);
                    setPerProject(d.records || []);
                }
            }
        } finally {
            setLoading(false);
        }
    }, [projectId, poId, status, search, toast]);

    const loadSync = useCallback(async () => {
        try {
            const r = await apiFetch("/api/zoho-books/bills/sync/status");
            if (r.ok) {
                const d = await r.json();
                setSync(d);
                // Pre-fill the date / scope the last sync used (server default: last 6 months, linked bills only).
                if (!optionsInit.current && d?.options) {
                    optionsInit.current = true;
                    setFromDate(d.options.fromDate || d.options.defaultFromDate || "");
                    setIncludeUnlinked(d.options.scope === "all");
                }
            }
        } catch { /* non-critical */ }
    }, []);

    useEffect(() => {
        const t = setTimeout(loadData, search ? 300 : 0);
        return () => clearTimeout(t);
    }, [loadData, search]);
    useEffect(() => { loadSync(); }, [loadSync]);

    // Poll while a sync is running; refresh the data when it finishes.
    useEffect(() => {
        if (!sync?.running) {
            if (wasRunning.current) {
                wasRunning.current = false;
                loadData();
                const ls = sync?.lastSync;
                if (ls?.cancelled) toast({ title: "Sync stopped", description: `${ls.created} new, ${ls.updated} updated before stopping. Click Sync again to continue.` });
                else if (sync?.lastError) toast({ title: "Zoho Books sync stopped", description: sync.lastError, variant: "destructive" });
                else if (ls) toast({ title: "Zoho Books bills synced", description: `${ls.created} new, ${ls.updated} updated, ${ls.unchanged} unchanged${ls.failed ? `, ${ls.failed} failed` : ""}.` });
            }
            return;
        }
        wasRunning.current = true;
        const t = setInterval(loadSync, 2000);
        return () => clearInterval(t);
    }, [sync?.running, sync?.lastError, sync?.lastSync, loadSync, loadData, toast]);

    const startSync = async (full: boolean) => {
        const r = await apiFetch("/api/zoho-books/bills/sync", {
            method: "POST",
            body: JSON.stringify({ full, fromDate: fromDate || undefined, scope: includeUnlinked ? "all" : "linked" }),
        });
        const d = await readJson(r);
        if (!r.ok) {
            toast({ title: "Could not start sync", description: d?.message || `Error ${r.status}`, variant: "destructive" });
            return;
        }
        setSync((s: any) => ({ ...(s || {}), running: true, progress: { phase: "starting" } }));
        loadSync();
    };

    const stopSync = async () => {
        const r = await apiFetch("/api/zoho-books/bills/sync/cancel", { method: "POST" });
        if (!r.ok) {
            const d = await readJson(r);
            toast({ title: "Could not stop sync", description: d?.message || `Error ${r.status}`, variant: "destructive" });
            return;
        }
        setSync((s: any) => ({ ...(s || {}), stopping: true, progress: { ...(s?.progress || {}), phase: "stopping" } }));
        loadSync();
    };

    const pruneUnlinked = async () => {
        if (!window.confirm("Remove bills that are not linked to any BuildEstimate PO or project from this app's local copy?\n\nNothing is changed in Zoho Books, and they will not be fetched again unless they get linked.")) return;
        const r = await apiFetch("/api/zoho-books/bills/prune-unlinked", { method: "POST" });
        const d = await readJson(r);
        if (!r.ok) {
            toast({ title: "Could not clean up", description: d?.message || `Error ${r.status}`, variant: "destructive" });
            return;
        }
        toast({ title: "Unlinked bills removed", description: `${d.removed} bill(s) removed from the local copy.` });
        loadData();
    };

    const projectName = useMemo(() => {
        const m = new Map(projects.map((p) => [p.id, p.name]));
        return (id: string) => m.get(id) || id;
    }, [projects]);

    const cards: { label: string; value: number; hint: string; tone?: string }[] = totals
        ? [
            { label: poMode ? "PO Amount" : "Approved PO Amount", value: totals.approved_po_amount, hint: poMode ? `This PO${poNumber ? ` (${poNumber})` : ""}` : "Total committed (approved / ordered / delivered POs)" },
            { label: "Actual Billed Amount", value: totals.actual_billed_amount, hint: "Valid vendor bills (excludes draft & void)", tone: "text-primary" },
            { label: "Paid Amount", value: totals.paid_amount, hint: "Actually paid to vendors", tone: "text-emerald-600" },
            { label: "Outstanding Amount", value: totals.outstanding_amount, hint: "Billed but still payable", tone: "text-rose-600" },
            { label: "Unbilled PO Balance", value: totals.unbilled_po_balance, hint: "PO commitment not yet billed", tone: "text-amber-600" },
        ]
        : [];

    const running = Boolean(sync?.running);
    const last = sync?.lastSync;
    const progress = sync?.progress;
    const hasError = Boolean(sync?.lastError || last?.fatalError);
    const statusText = running && progress?.phase === "stopping"
        ? "Stopping… finishing the bill in progress."
        : running
            ? `Syncing… ${progress?.phase === "fetching" ? `${progress.done || 0}/${progress.total || 0} bills` : "reading bill list"}`
            : last?.cancelled
                ? `Last sync was stopped at ${new Date(last.finishedAt).toLocaleString()} — ${last.created} new · ${last.updated} updated before stopping. Click Sync to continue.`
                : last?.fatalError
                    ? `Last sync attempt ${new Date(last.finishedAt).toLocaleString()} did not complete — no bills were read from Zoho.`
                    : last
                        ? `Last synced ${new Date(last.finishedAt).toLocaleString()} · bills dated ${last.fromDate || "—"} onwards: ${last.listed} in Zoho · ${last.created} new · ${last.updated} updated${last.skippedUnlinked ? ` · ${last.skippedUnlinked} not linked to BuildEstimate (not stored)` : ""}${last.failed ? ` · ${last.failed} failed` : ""}${last.apiCalls ? ` · ${last.apiCalls} Zoho calls` : ""}`
                        : "Not synced yet. Click “Sync from Zoho Books” to fetch bills (read-only; nothing is changed in Zoho).";

    return (
        <div className="space-y-4">
            {/* Sync bar: status lives behind the round (i) button so every control fits in one row */}
            <Card className="border-slate-200 shadow-sm">
                <CardContent className="py-3 flex flex-wrap lg:flex-nowrap items-center justify-between gap-3">
                    <div ref={infoBox} className="relative flex items-center gap-2 shrink-0">
                        <div className="font-medium text-sm whitespace-nowrap">Zoho Books Bills</div>
                        <button
                            type="button"
                            onClick={() => setShowInfo((v) => !v)}
                            aria-label="Sync status details"
                            title="Sync status"
                            className={`relative flex h-6 w-6 items-center justify-center rounded-full border transition-colors ${hasError ? "border-rose-300 bg-rose-50 text-rose-600 hover:bg-rose-100"
                                : last?.cancelled ? "border-amber-300 bg-amber-50 text-amber-600 hover:bg-amber-100"
                                    : "border-slate-300 bg-slate-50 text-slate-600 hover:bg-slate-100"
                                }`}
                        >
                            <Info className="h-3.5 w-3.5" />
                            {(hasError || last?.cancelled) && !running && (
                                <span className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ${hasError ? "bg-rose-500" : "bg-amber-500"}`} />
                            )}
                        </button>
                        {running && (
                            <span className="text-xs text-muted-foreground whitespace-nowrap">
                                {progress?.phase === "stopping" ? "Stopping…" : progress?.phase === "fetching" ? `Syncing ${progress.done || 0}/${progress.total || 0}` : "Syncing…"}
                            </span>
                        )}
                        {showInfo && (
                            <div className="absolute left-0 top-full z-50 mt-2 w-[min(32rem,85vw)] rounded-md border bg-popover p-3 text-xs text-popover-foreground shadow-lg space-y-1.5">
                                <div className="text-muted-foreground">{statusText}</div>
                                {hasError && !running && (
                                    <div className="text-rose-600">
                                        {sync?.lastError || last?.fatalError}
                                        <span className="block text-muted-foreground mt-1">This is Zoho refusing the request, not a BuildEstimate sync problem. After the administrator re-authorizes Zoho, click “Sync from Zoho Books” again; this message clears on the next successful sync.</span>
                                    </div>
                                )}
                                {sync && sync.configured === false && (
                                    <div className="text-amber-600">Zoho Books is not fully configured on the server.</div>
                                )}
                            </div>
                        )}
                    </div>
                    <div className="flex flex-wrap lg:flex-nowrap items-center gap-2">
                        {!poMode && <label className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap" title="Only bills dated on or after this day are read from Zoho Books (plus older unpaid bills we already hold)">
                            Bills from
                            <Input type="date" value={fromDate} max={new Date().toISOString().slice(0, 10)} disabled={running}
                                onChange={(e) => setFromDate(e.target.value)} className="h-9 w-[9.5rem]" />
                        </label>}
                        {!poMode && <label className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap" title="Off (recommended): store only bills tied to a BuildEstimate PO or a mapped project. On: store every bill in the date range, including bills not linked to a PO.">
                            <input type="checkbox" checked={includeUnlinked} disabled={running} onChange={(e) => setIncludeUnlinked(e.target.checked)} />
                            Include unlinked
                        </label>}
                        {canMap && !poMode && (
                            <Button variant="outline" size="sm" disabled={running} onClick={pruneUnlinked} className="h-9 gap-1.5 whitespace-nowrap" title="Remove stored bills that are not linked to any BuildEstimate PO or project">
                                <Trash2 className="h-4 w-4" /> Remove unlinked
                            </Button>
                        )}
                        {canMap && !poMode && (
                            <Button variant="outline" size="sm" onClick={() => setShowMapping(true)} className="h-9 gap-1.5 whitespace-nowrap">
                                <Link2 className="h-4 w-4" /> Project mapping
                            </Button>
                        )}
                        {running && (
                            <Button variant="destructive" size="sm" disabled={sync?.stopping} onClick={stopSync} className="h-9 whitespace-nowrap" title="Stop this sync. Bills already saved are kept; the next sync continues from there.">
                                {sync?.stopping ? "Stopping…" : "Stop sync"}
                            </Button>
                        )}
                        <Button size="sm" disabled={running} onClick={() => startSync(false)} className="h-9 gap-1.5 whitespace-nowrap">
                            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                            Sync from Zoho Books
                        </Button>
                    </div>
                </CardContent>
            </Card>

            {/* Project-wise financial tracking */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                {cards.map((c) => (
                    <Card key={c.label} className="border-slate-200 shadow-sm">
                        <CardContent className="py-3">
                            <div className="text-xs text-muted-foreground">{c.label}</div>
                            <div className={`text-lg font-bold mt-0.5 ${c.tone || ""}`}>{inr(c.value)}</div>
                            <div className="text-[11px] text-muted-foreground mt-0.5 leading-tight">{c.hint}</div>
                        </CardContent>
                    </Card>
                ))}
            </div>
            {totals && (totals.billed_without_po > 0 || totals.over_billed > 0) && (
                <div className="text-xs text-muted-foreground -mt-2">
                    {totals.billed_without_po > 0 && <span>Includes {inr(totals.billed_without_po)} billed directly in Zoho (no PO). </span>}
                    {totals.over_billed > 0 && <span className="text-amber-700">{inr(totals.over_billed)} billed above PO value on some POs.</span>}
                </div>
            )}

            {!scoped && projectId === "all" && perProject.length > 0 && (
                <Card className="border-slate-200 shadow-sm">
                    <CardHeader className="pb-2"><CardTitle className="text-base">Project-wise financials</CardTitle></CardHeader>
                    <CardContent className="overflow-x-auto pt-0">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Project</TableHead>
                                    <TableHead className="text-right">Approved PO</TableHead>
                                    <TableHead className="text-right">Actual Billed</TableHead>
                                    <TableHead className="text-right">Paid</TableHead>
                                    <TableHead className="text-right">Outstanding</TableHead>
                                    <TableHead className="text-right">Unbilled PO Balance</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {perProject.map((r) => (
                                    <TableRow key={r.project_id || "none"} className={r.project_id ? "cursor-pointer hover:bg-muted/40" : ""} onClick={() => r.project_id && setProjectId(r.project_id)}>
                                        <TableCell className="font-medium">{r.project_name}<span className="text-xs text-muted-foreground ml-2">{r.po_count} PO · {r.bill_count} bills</span></TableCell>
                                        <TableCell className="text-right">{inr(r.approved_po_amount)}</TableCell>
                                        <TableCell className="text-right font-semibold">{inr(r.actual_billed_amount)}</TableCell>
                                        <TableCell className="text-right text-emerald-700">{inr(r.paid_amount)}</TableCell>
                                        <TableCell className="text-right text-rose-700">{inr(r.outstanding_amount)}</TableCell>
                                        <TableCell className="text-right text-amber-700">{inr(r.unbilled_po_balance)}</TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </CardContent>
                </Card>
            )}

            {/* Filters */}
            <div className="flex flex-col md:flex-row gap-2">
                <div className="relative flex-1 max-w-md">
                    <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-9 h-9" placeholder="Search bill no., vendor, PO or project…" value={search} onChange={(e) => setSearch(e.target.value)} />
                </div>
                {!scoped && <ProjectPicker value={projectId} onChange={setProjectId} projects={projects} className="w-full md:w-64" />}
                <Select value={status} onValueChange={setStatus}>
                    <SelectTrigger className="h-9 w-full md:w-44"><SelectValue placeholder="All statuses" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="all">All statuses</SelectItem>
                        {["open", "overdue", "partially_paid", "paid", "draft", "void"].map((s) => <SelectItem key={s} value={s}>{statusLabel(s)}</SelectItem>)}
                    </SelectContent>
                </Select>
            </div>

            {detailId ? (
                /* Split view: compact bill list on the left, selected bill's details on the right */
                <div className="grid grid-cols-1 lg:grid-cols-[22rem_minmax(0,1fr)] gap-3 items-start">
                    <Card className="border-slate-200 shadow-sm">
                        <CardContent className="p-0 max-h-[80vh] overflow-y-auto divide-y">
                            {bills.map((b) => {
                                const sel = b.id === detailId;
                                const amt = poMode && b.poAllocated ? b.poAllocated.total : b.totalAmount;
                                return (
                                    <button
                                        key={b.id}
                                        type="button"
                                        onClick={() => setDetailId(b.id)}
                                        className={`w-full text-left px-3 py-2.5 hover:bg-muted/50 ${sel ? "bg-primary/5 border-l-2 border-primary" : "border-l-2 border-transparent"} ${b.countsAsBilled ? "" : "opacity-60"}`}
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="font-medium text-sm text-primary truncate">{b.billNumber || "—"}</span>
                                            <span className="text-sm font-semibold whitespace-nowrap">{inr(amt)}</span>
                                        </div>
                                        <div className="text-xs text-muted-foreground truncate">{b.vendorName || "—"}</div>
                                        <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                                            <span className="truncate">{fmtDate(b.billDate)} · {b.poNumber || "No PO"}</span>
                                            <StatusBadge status={b.status} counts={b.countsAsBilled} />
                                        </div>
                                    </button>
                                );
                            })}
                            {!loading && total > bills.length && (
                                <div className="px-3 py-2 text-xs text-muted-foreground">Showing the latest {bills.length} of {total} — narrow the filters to see others.</div>
                            )}
                        </CardContent>
                    </Card>
                    <BillDetailPane billId={detailId} onClose={() => setDetailId(null)} />
                </div>
            ) : (
                <>
                    {/* Bills table */}
                    <Card className="border-slate-200 shadow-sm">
                        <CardContent className="p-0 overflow-x-auto">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Bill No.</TableHead>
                                        <TableHead>Vendor</TableHead>
                                        <TableHead>Related PO</TableHead>
                                        <TableHead>Bill Date</TableHead>
                                        <TableHead className="text-right">Bill Amount</TableHead>
                                        <TableHead className="text-right">Tax</TableHead>
                                        <TableHead className="text-right">Total</TableHead>
                                        <TableHead className="text-right">Paid</TableHead>
                                        <TableHead className="text-right">Outstanding</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead>Project</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {loading ? (
                                        <TableRow><TableCell colSpan={11} className="text-center py-10 text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline mr-2" />Loading bills…</TableCell></TableRow>
                                    ) : bills.length === 0 ? (
                                        <TableRow><TableCell colSpan={11} className="text-center py-10 text-sm text-muted-foreground">
                                            {poMode ? "No bills are linked to this PO yet." : last && !last.fatalError ? "No bills match these filters." : "No bills yet. Use “Sync from Zoho Books” to fetch them."}
                                        </TableCell></TableRow>
                                    ) : bills.map((b) => (
                                        <TableRow key={b.id} className={`cursor-pointer hover:bg-muted/40 ${b.countsAsBilled ? "" : "opacity-60"}`} onClick={() => setDetailId(b.id)}>
                                            <TableCell className="font-medium text-primary">{b.billNumber || "—"}</TableCell>
                                            <TableCell>{b.vendorName || "—"}</TableCell>
                                            <TableCell>{b.poNumber || <span className="text-muted-foreground">No PO</span>}</TableCell>
                                            <TableCell>{fmtDate(b.billDate)}</TableCell>
                                            <TableCell className="text-right">{inr(poMode && b.poAllocated ? b.poAllocated.total - b.poAllocated.tax : b.billAmount)}</TableCell>
                                            <TableCell className="text-right">{inr(poMode && b.poAllocated ? b.poAllocated.tax : b.taxAmount)}</TableCell>
                                            <TableCell className="text-right font-semibold">{inr(poMode && b.poAllocated ? b.poAllocated.total : b.totalAmount)}</TableCell>
                                            <TableCell className="text-right">{inr(poMode && b.poAllocated ? b.poAllocated.paid : b.paidAmount)}</TableCell>
                                            <TableCell className="text-right">{inr(poMode && b.poAllocated ? b.poAllocated.outstanding : b.outstandingAmount)}</TableCell>
                                            <TableCell><StatusBadge status={b.status} counts={b.countsAsBilled} /></TableCell>
                                            <TableCell>{b.projectName ? (b.unassigned && b.projectName === "Unassigned" ? <span className="text-amber-700">Unassigned</span> : b.projectName) : <span className="text-muted-foreground">—</span>}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </CardContent>
                    </Card>
                </>
            )}
            {!detailId && !loading && total > bills.length && (
                <div className="text-xs text-muted-foreground">Showing the latest {bills.length} of {total} bills — narrow the filters to see others.</div>
            )}

            {canMap && !poMode && (
                <MappingDialog open={showMapping} onClose={() => { setShowMapping(false); loadData(); }} projects={projects} projectName={projectName} />
            )}
        </div>
    );
}

// ------------------------------------------------------------------ detail dialog
/** Zoho-style side view: the selected bill's details shown next to the bill list (no pop-up). */
function BillDetailPane({ billId, onClose }: { billId: string | null; onClose: () => void }) {
    const [bill, setBill] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    useEffect(() => {
        if (!billId) { setBill(null); return; }
        let cancelled = false;
        setLoading(true);
        apiFetch(`/api/zoho-books/bills/${billId}`)
            .then(async (r) => (r.ok ? r.json() : null))
            .then((d) => { if (!cancelled) setBill(d); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [billId]);

    return (
        <Card className="border-slate-200 shadow-sm lg:sticky lg:top-2 self-start">
            <CardContent className="p-4 max-h-[80vh] overflow-y-auto">
                <div className="flex items-start justify-between gap-3 mb-3">
                    <div>
                        <div className="flex items-center gap-2 font-semibold">
                            Bill {bill?.billNumber || ""} {bill && <StatusBadge status={bill.status} counts={bill.countsAsBilled} />}
                        </div>
                        <div className="text-xs text-muted-foreground">Fetched from Zoho Books (read-only). Edit bills in Zoho Books; changes appear here after the next sync.</div>
                    </div>
                    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={onClose} title="Close"><X className="h-4 w-4" /></Button>
                </div>
                {loading || !bill ? (
                    <div className="py-10 text-center text-muted-foreground">{loading ? <Loader2 className="h-5 w-5 animate-spin inline" /> : "Bill not found."}</div>
                ) : (
                    <div className="space-y-4 text-sm">
                        {!bill.countsAsBilled && (
                            <div className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
                                {bill.deletedInZoho ? "This bill was deleted in Zoho Books." : `A ${statusLabel(bill.status)} bill is not counted in billed / outstanding totals.`}
                            </div>
                        )}
                        <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
                            <Field label="Vendor" value={bill.vendorName} />
                            <Field label="Bill date" value={fmtDate(bill.billDate)} />
                            <Field label="Due date" value={fmtDate(bill.dueDate)} />
                            <Field label="Reference" value={bill.referenceNumber} />
                            <Field label="Bill amount" value={inr(bill.billAmount)} />
                            <Field label="Tax" value={inr(bill.taxAmount)} />
                            <Field label="Total" value={inr(bill.totalAmount)} bold />
                            <Field label="Paid / Outstanding" value={`${inr(bill.paidAmount)} / ${inr(bill.outstandingAmount)}`} />
                        </div>

                        <div>
                            <div className="font-semibold mb-1">Linked Purchase Order &amp; project</div>
                            <Table>
                                <TableHeader><TableRow>
                                    <TableHead>PO</TableHead><TableHead>Project</TableHead><TableHead>Project link</TableHead>
                                    <TableHead className="text-right">Billed here</TableHead><TableHead className="text-right">Paid</TableHead><TableHead className="text-right">Outstanding</TableHead>
                                </TableRow></TableHeader>
                                <TableBody>
                                    {bill.allocations.map((a: any, i: number) => (
                                        <TableRow key={i}>
                                            <TableCell>{a.poNumber || <span className="text-muted-foreground">No PO</span>}{a.poTotal != null && <span className="text-xs text-muted-foreground ml-1">(PO {inr(a.poTotal)})</span>}</TableCell>
                                            <TableCell>{a.projectName || <span className="text-amber-700">Unassigned</span>}</TableCell>
                                            <TableCell className="text-xs text-muted-foreground">{a.projectSource === "po" ? "via PO" : a.projectSource === "zoho_project_map" ? "Zoho project mapping" : a.projectSource === "bill_override" ? "assigned manually" : "—"}</TableCell>
                                            <TableCell className="text-right">{inr(a.total)}</TableCell>
                                            <TableCell className="text-right">{inr(a.paid)}</TableCell>
                                            <TableCell className="text-right">{inr(a.outstanding)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>

                        <div>
                            <div className="font-semibold mb-1">Line items</div>
                            <Table>
                                <TableHeader><TableRow>
                                    <TableHead>Item</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Rate</TableHead>
                                    <TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Tax %</TableHead><TableHead>Matched PO line</TableHead>
                                </TableRow></TableHeader>
                                <TableBody>
                                    {bill.lines.length === 0 ? (
                                        <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-4">No line items.</TableCell></TableRow>
                                    ) : bill.lines.map((l: any, i: number) => (
                                        <TableRow key={i}>
                                            <TableCell>{l.name || "—"}{l.description && <div className="text-xs text-muted-foreground">{l.description}</div>}</TableCell>
                                            <TableCell className="text-right">{l.quantity}</TableCell>
                                            <TableCell className="text-right">{inr(l.rate)}</TableCell>
                                            <TableCell className="text-right">{inr(l.amount)}</TableCell>
                                            <TableCell className="text-right">{l.taxPercentage ?? "—"}</TableCell>
                                            <TableCell className="text-xs">
                                                {l.matchedPoItemName
                                                    ? <span className="text-emerald-700">{l.matchedPoItemName}{l.matchedPoItemQty != null && ` (PO qty ${l.matchedPoItemQty})`}</span>
                                                    : l.zohoPoItemId ? <span className="text-muted-foreground">PO line in Zoho (no local match)</span> : <span className="text-muted-foreground">Not against a PO line</span>}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}

function Field({ label, value, bold }: { label: string; value: any; bold?: boolean }) {
    return (
        <div>
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className={bold ? "font-semibold" : ""}>{value || "—"}</div>
        </div>
    );
}

// ------------------------------------------------------------------ mapping dialog
function MappingDialog({ open, onClose, projects, projectName }: { open: boolean; onClose: () => void; projects: ProjectLite[]; projectName: (id: string) => string }) {
    const { toast } = useToast();
    const [data, setData] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    const [choice, setChoice] = useState<Record<string, string>>({});

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const r = await apiFetch("/api/zoho-books/bills/mapping");
            if (r.ok) setData(await r.json());
        } finally { setLoading(false); }
    }, []);
    useEffect(() => { if (open) load(); }, [open, load]);

    const save = async (type: "zoho_project" | "bill", refId: string, label?: string) => {
        const projectId = choice[`${type}:${refId}`];
        if (!projectId) return;
        const r = await apiFetch("/api/zoho-books/bills/mapping", { method: "POST", body: JSON.stringify({ type, refId, projectId, label }) });
        const d = await readJson(r);
        if (!r.ok) { toast({ title: "Could not save mapping", description: d?.message, variant: "destructive" }); return; }
        toast({ title: "Mapping saved", description: `${d.billsRecalculated} bill(s) re-linked.` });
        load();
    };
    const remove = async (type: string, refId: string) => {
        const r = await apiFetch("/api/zoho-books/bills/mapping", { method: "DELETE", body: JSON.stringify({ type, refId }) });
        if (r.ok) { toast({ title: "Mapping removed" }); load(); }
    };

    // One lightweight searchable picker per row (its list only exists while open), instead of a heavy Select per row.
    const picker = (key: string, suggestionIds: string[] = []) => {
        const ordered = suggestionIds.length ? [...projects.filter((p) => suggestionIds.includes(p.id)), ...projects.filter((p) => !suggestionIds.includes(p.id))] : projects;
        return (
            <ProjectPicker
                value={choice[key] || ""}
                onChange={(v) => setChoice((c) => ({ ...c, [key]: v }))}
                projects={ordered}
                allowAll={false}
                placeholder="Choose BuildEstimate project"
                className="w-60"
            />
        );
    };
    const [zLimit, setZLimit] = useState(25);
    const [bLimit, setBLimit] = useState(25);
    useEffect(() => { if (open) { setZLimit(25); setBLimit(25); } }, [open]);

    return (
        <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
            <DialogContent className="max-w-3xl max-h-[88vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>Project mapping for Zoho bills</DialogTitle>
                    <DialogDescription>
                        Bills raised against a BuildEstimate PO are linked to that PO's project automatically. Bills created directly in Zoho Books need an explicit link below.
                        Names are only offered as suggestions — nothing is linked until you confirm.
                    </DialogDescription>
                </DialogHeader>
                {loading || !data ? (
                    <div className="py-8 text-center"><Loader2 className="h-5 w-5 animate-spin inline" /></div>
                ) : (
                    <div className="space-y-5 text-sm">
                        <section>
                            <div className="font-semibold mb-1">Zoho projects not linked yet ({data.unmappedZohoProjects.length})</div>
                            {data.unmappedZohoProjects.length === 0 && <div className="text-xs text-muted-foreground">None.</div>}
                            {data.unmappedZohoProjects.slice(0, zLimit).map((z: any) => (
                                <div key={z.zoho_project_id} className="flex flex-wrap items-center gap-2 py-1.5 border-b">
                                    <div className="flex-1 min-w-[180px]">
                                        <div className="font-medium">{z.zoho_project_name || z.zoho_project_id}</div>
                                        <div className="text-xs text-muted-foreground">{z.bill_count} bill(s) · Zoho ID {z.zoho_project_id}</div>
                                    </div>
                                    {picker(`zoho_project:${z.zoho_project_id}`, (z.suggestion || []).map((s: any) => s.id))}
                                    <Button size="sm" className="h-8" disabled={!choice[`zoho_project:${z.zoho_project_id}`]} onClick={() => save("zoho_project", z.zoho_project_id, z.zoho_project_name)}>Link</Button>
                                </div>
                            ))}
                            {data.unmappedZohoProjects.length > zLimit && (
                                <Button variant="ghost" size="sm" className="mt-1 h-8" onClick={() => setZLimit((n) => n + 25)}>Show more ({data.unmappedZohoProjects.length - zLimit} left)</Button>
                            )}
                        </section>
                        <section>
                            <div className="font-semibold mb-1">Bills without a project ({data.unassignedBills.length})</div>
                            {data.unassignedBills.length === 0 && <div className="text-xs text-muted-foreground">None.</div>}
                            {data.unassignedBills.slice(0, bLimit).map((b: any) => (
                                <div key={b.zoho_bill_id} className="flex flex-wrap items-center gap-2 py-1.5 border-b">
                                    <div className="flex-1 min-w-[180px]">
                                        <div className="font-medium">{b.bill_number || b.zoho_bill_id} <span className="text-muted-foreground font-normal">· {b.vendor_name}</span></div>
                                        <div className="text-xs text-muted-foreground">{inr(b.total)} · {statusLabel(b.status)}</div>
                                    </div>
                                    {picker(`bill:${b.zoho_bill_id}`)}
                                    <Button size="sm" className="h-8" disabled={!choice[`bill:${b.zoho_bill_id}`]} onClick={() => save("bill", b.zoho_bill_id, b.bill_number)}>Assign</Button>
                                </div>
                            ))}
                            {data.unassignedBills.length > bLimit && (
                                <Button variant="ghost" size="sm" className="mt-1 h-8" onClick={() => setBLimit((n) => n + 25)}>Show more ({data.unassignedBills.length - bLimit} left)</Button>
                            )}
                        </section>
                        <section>
                            <div className="font-semibold mb-1">Existing links ({data.mappings.length})</div>
                            {data.mappings.length === 0 && <div className="text-xs text-muted-foreground">None.</div>}
                            {data.mappings.map((m: any) => (
                                <div key={`${m.map_type}:${m.ref_id}`} className="flex items-center gap-2 py-1.5 border-b">
                                    <div className="flex-1">
                                        <span className="font-medium">{m.label || m.ref_id}</span>
                                        <span className="text-xs text-muted-foreground"> ({m.map_type === "bill" ? "single bill" : "Zoho project"}) → </span>
                                        <span>{m.project_name || projectName(m.project_id)}</span>
                                    </div>
                                    <Button size="icon" variant="ghost" className="h-8 w-8" onClick={() => remove(m.map_type, m.ref_id)} title="Remove link"><Trash2 className="h-4 w-4" /></Button>
                                </div>
                            ))}
                        </section>
                    </div>
                )}
            </DialogContent>
        </Dialog>
    );
}

export default ZohoBillsPanel;

// ------------------------------------------------------------------ PO split view
type PoSummaryRow = {
    poId: string; poNumber: string | null; projectId: string | null; vendorName: string | null; status: string | null;
    poTotal: number; billed: number; paid: number; outstanding: number; billCount: number; unbilledBalance: number; overBilled: number;
};

/**
 * Zoho-style purchase-order view: PO list on the left, the selected PO's billing on the right
 * (totals, its bills, and line-wise billed vs ordered). Read-only; uses the same /api/zoho-books/bills/* endpoints.
 * Usage: <ZohoPoSplitView projectId={projectId} />   (omit projectId for all projects)
 */
export function ZohoPoSplitView({ projectId, initialPoId }: { projectId?: string; initialPoId?: string }) {
    const [pos, setPos] = useState<PoSummaryRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [search, setSearch] = useState("");
    const [selected, setSelected] = useState<string | null>(initialPoId || null);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        const qs = new URLSearchParams();
        if (projectId && projectId !== "all") qs.set("projectId", projectId);
        apiFetch(`/api/zoho-books/bills/po-summary?${qs.toString()}`)
            .then(async (r) => (r.ok ? r.json() : { pos: [] }))
            .then((d) => {
                if (cancelled) return;
                const list: PoSummaryRow[] = d.pos || [];
                setPos(list);
                setSelected((cur) => (cur && list.some((x) => x.poId === cur) ? cur : list[0]?.poId || null));
            })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [projectId]);

    const needle = search.trim().toLowerCase();
    const shown = useMemo(
        () => (needle ? pos.filter((x) => `${x.poNumber || ""} ${x.vendorName || ""}`.toLowerCase().includes(needle)) : pos),
        [pos, needle]
    );
    const current = pos.find((x) => x.poId === selected) || null;

    return (
        <div className="grid grid-cols-1 lg:grid-cols-[22rem_minmax(0,1fr)] gap-3 items-start">
            <Card className="border-slate-200 shadow-sm">
                <div className="relative border-b p-2">
                    <Search className="pointer-events-none absolute left-4 top-4 h-4 w-4 text-muted-foreground" />
                    <Input className="h-8 pl-8" placeholder="Search PO or vendor…" value={search} onChange={(e) => setSearch(e.target.value)} />
                </div>
                <CardContent className="p-0 max-h-[75vh] overflow-y-auto divide-y">
                    {loading ? (
                        <div className="py-8 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></div>
                    ) : shown.length === 0 ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">No purchase orders.</div>
                    ) : shown.map((x) => (
                        <button
                            key={x.poId}
                            type="button"
                            onClick={() => setSelected(x.poId)}
                            className={`w-full text-left px-3 py-2.5 hover:bg-muted/50 ${x.poId === selected ? "bg-primary/5 border-l-2 border-primary" : "border-l-2 border-transparent"}`}
                        >
                            <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-sm text-primary truncate">{x.poNumber || "—"}</span>
                                <span className="text-sm font-semibold whitespace-nowrap">{inr(x.poTotal)}</span>
                            </div>
                            <div className="text-xs text-muted-foreground truncate">{x.vendorName || "—"}</div>
                            <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                                <span>{x.billCount} bill{x.billCount === 1 ? "" : "s"} · billed {inr(x.billed)}</span>
                                {x.status && <Badge variant="outline" className="text-[10px]">{statusLabel(x.status)}</Badge>}
                            </div>
                        </button>
                    ))}
                </CardContent>
            </Card>
            {current ? <PoDetailPane po={current} /> : !loading && <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">Select a purchase order.</CardContent></Card>}
        </div>
    );
}

function PoDetailPane({ po }: { po: PoSummaryRow }) {
    const [bills, setBills] = useState<BillRow[]>([]);
    const [lines, setLines] = useState<any>(null);
    const [loading, setLoading] = useState(true);
    const [openBill, setOpenBill] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setOpenBill(null);
        Promise.all([
            apiFetch(`/api/zoho-books/bills?poId=${encodeURIComponent(po.poId)}&limit=200`).then(async (r) => (r.ok ? r.json() : { bills: [] })),
            apiFetch(`/api/zoho-books/bills/po/${encodeURIComponent(po.poId)}/lines`).then(async (r) => (r.ok ? r.json() : null)),
        ]).then(([b, l]) => { if (!cancelled) { setBills(b.bills || []); setLines(l); } })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [po.poId]);

    const tiles = [
        { label: "PO amount", value: po.poTotal, cls: "" },
        { label: "Billed", value: po.billed, cls: "text-blue-600" },
        { label: "Paid", value: po.paid, cls: "text-emerald-600" },
        { label: "Outstanding", value: po.outstanding, cls: "text-rose-600" },
        { label: "Unbilled balance", value: po.unbilledBalance, cls: "text-amber-600" },
    ];

    return (
        <Card className="border-slate-200 shadow-sm lg:sticky lg:top-2 self-start">
            <CardContent className="p-4 max-h-[80vh] overflow-y-auto space-y-4 text-sm">
                <div>
                    <div className="flex items-center gap-2 font-semibold text-base">
                        PO {po.poNumber || ""} {po.status && <Badge variant="outline">{statusLabel(po.status)}</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground">{po.vendorName || "—"}</div>
                </div>

                <div className="grid grid-cols-2 xl:grid-cols-5 gap-3">
                    {tiles.map((t) => (
                        <div key={t.label} className="rounded-md border p-2">
                            <div className="text-xs text-muted-foreground">{t.label}</div>
                            <div className={`font-semibold ${t.cls}`}>{inr(t.value)}</div>
                        </div>
                    ))}
                </div>
                {po.overBilled > 0 && (
                    <div className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">{inr(po.overBilled)} billed above this PO's value.</div>
                )}

                {loading ? (
                    <div className="py-8 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></div>
                ) : (
                    <>
                        <div>
                            <div className="font-semibold mb-1">Bills against this PO</div>
                            <div className="overflow-x-auto">
                                <Table>
                                    <TableHeader><TableRow>
                                        <TableHead>Bill No.</TableHead><TableHead>Date</TableHead><TableHead className="text-right">Total</TableHead>
                                        <TableHead className="text-right">Paid</TableHead><TableHead className="text-right">Outstanding</TableHead><TableHead>Status</TableHead>
                                    </TableRow></TableHeader>
                                    <TableBody>
                                        {bills.length === 0 ? (
                                            <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-4">No bills against this PO yet.</TableCell></TableRow>
                                        ) : bills.map((b) => {
                                            const a = b.poAllocated;
                                            return (
                                                <TableRow key={b.id} className={`cursor-pointer hover:bg-muted/40 ${b.countsAsBilled ? "" : "opacity-60"}`} onClick={() => setOpenBill(openBill === b.id ? null : b.id)}>
                                                    <TableCell className="font-medium text-primary">{b.billNumber || "—"}</TableCell>
                                                    <TableCell>{fmtDate(b.billDate)}</TableCell>
                                                    <TableCell className="text-right font-semibold">{inr(a ? a.total : b.totalAmount)}</TableCell>
                                                    <TableCell className="text-right">{inr(a ? a.paid : b.paidAmount)}</TableCell>
                                                    <TableCell className="text-right">{inr(a ? a.outstanding : b.outstandingAmount)}</TableCell>
                                                    <TableCell><StatusBadge status={b.status} counts={b.countsAsBilled} /></TableCell>
                                                </TableRow>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                            </div>
                            {openBill && <div className="mt-3"><BillDetailPane billId={openBill} onClose={() => setOpenBill(null)} /></div>}
                        </div>

                        {lines && lines.lines.length > 0 && (
                            <div>
                                <div className="font-semibold mb-1">Line-wise billing</div>
                                <div className="overflow-x-auto">
                                    <Table>
                                        <TableHeader><TableRow>
                                            <TableHead>Item</TableHead><TableHead className="text-right">Ordered qty</TableHead><TableHead className="text-right">Billed qty</TableHead>
                                            <TableHead className="text-right">Balance qty</TableHead><TableHead className="text-right">Ordered amt</TableHead><TableHead className="text-right">Billed amt</TableHead>
                                        </TableRow></TableHeader>
                                        <TableBody>
                                            {lines.lines.map((l: any) => (
                                                <TableRow key={l.itemId}>
                                                    <TableCell>{l.item}{l.unit && <span className="text-xs text-muted-foreground ml-1">({l.unit})</span>}</TableCell>
                                                    <TableCell className="text-right">{l.orderedQty}</TableCell>
                                                    <TableCell className="text-right">{l.billedQty}</TableCell>
                                                    <TableCell className="text-right">{l.balanceQty}</TableCell>
                                                    <TableCell className="text-right">{inr(l.orderedAmount)}</TableCell>
                                                    <TableCell className="text-right">{inr(l.billedAmount)}</TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </div>
                                {lines.unmatchedBillLines?.count > 0 && (
                                    <div className="mt-1 text-xs text-muted-foreground">{lines.unmatchedBillLines.count} bill line(s) worth {inr(lines.unmatchedBillLines.amount)} could not be matched to a PO line.</div>
                                )}
                            </div>
                        )}
                    </>
                )}
            </CardContent>
        </Card>
    );
}

// ------------------------------------------------------------------ PO side drawer (for the Purchase Orders list)
/**
 * Slide-over that opens from the right of the Purchase Orders list and shows Zoho billing for a PO
 * (totals, bills against it, line-wise billing) without leaving the list.
 * Pass every PO of an annexure group (all its versions) as `pos`; with more than one, a chip per PO lets the
 * user switch between them, starting on the first one that has bills.
 * Usage: <PoBillingDrawer pos={billPos} onClose={() => setBillPos(null)} />
 */
export function PoBillingDrawer({ pos, onClose }: { pos: { id: string; number: string }[] | null; onClose: () => void }) {
    const [summaries, setSummaries] = useState<Record<string, PoSummaryRow | null>>({});
    const [loading, setLoading] = useState(false);
    const [active, setActive] = useState<string | null>(null);
    const key = pos ? pos.map((x) => x.id).join(",") : "";

    useEffect(() => {
        if (!pos || pos.length === 0) { setSummaries({}); setActive(null); return; }
        let cancelled = false;
        setLoading(true);
        setSummaries({});
        Promise.all(pos.map(async (x) => {
            try {
                const r = await apiFetch(`/api/zoho-books/bills/po-summary?poId=${encodeURIComponent(x.id)}`);
                const d = r.ok ? await r.json() : { pos: [] };
                return [x.id, (d.pos || [])[0] || null] as const;
            } catch { return [x.id, null] as const; }
        })).then((entries) => {
            if (cancelled) return;
            const map: Record<string, PoSummaryRow | null> = Object.fromEntries(entries);
            setSummaries(map);
            setActive((pos.find((x) => (map[x.id]?.billCount || 0) > 0) || pos[0]).id);
        }).finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    useEffect(() => {
        if (!pos) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [pos, onClose]);

    if (!pos || pos.length === 0) return null;
    const current = active ? summaries[active] : null;
    const activeNumber = pos.find((x) => x.id === active)?.number || pos[0].number;
    return (
        <div className="fixed inset-0 z-50 flex justify-end">
            <div className="absolute inset-0 bg-black/30" onClick={onClose} />
            <div className="relative h-full w-[min(48rem,100vw)] bg-background shadow-2xl border-l overflow-y-auto p-3">
                <div className="flex items-center justify-between mb-2">
                    <div className="font-semibold">Zoho billing · {activeNumber}</div>
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onClose} title="Close"><X className="h-4 w-4" /></Button>
                </div>
                {pos.length > 1 && (
                    <div className="flex flex-wrap gap-1.5 mb-3">
                        {pos.map((x) => {
                            const n = summaries[x.id]?.billCount || 0;
                            return (
                                <button key={x.id} type="button" onClick={() => setActive(x.id)}
                                    className={`rounded-full border px-2.5 py-1 text-xs ${x.id === active ? "bg-primary text-primary-foreground border-primary" : "hover:bg-muted"}`}>
                                    {x.number}{!loading && n > 0 ? ` · ${n} bill${n === 1 ? "" : "s"}` : ""}
                                </button>
                            );
                        })}
                    </div>
                )}
                {loading ? (
                    <div className="py-16 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></div>
                ) : current ? (
                    <PoDetailPane po={current} />
                ) : (
                    <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">
                        No Zoho bills found for this PO yet. Bills appear here after they are raised against it in Zoho Books and synced from the Bills tab.
                    </CardContent></Card>
                )}
            </div>
        </div>
    );
}

/** Zoho billing of ONE purchase order (totals, bills, line-wise billing). Used inside the PO side view. */
export function PoBillingSection({ poId }: { poId: string }) {
    const [po, setPo] = useState<PoSummaryRow | null>(null);
    const [loading, setLoading] = useState(true);
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setPo(null);
        apiFetch(`/api/zoho-books/bills/po-summary?poId=${encodeURIComponent(poId)}`)
            .then(async (r) => (r.ok ? r.json() : { pos: [] }))
            .then((d) => { if (!cancelled) setPo((d.pos || [])[0] || null); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [poId]);
    if (loading) return <div className="py-16 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></div>;
    if (!po) {
        return (
            <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">
                No Zoho bills found for this PO yet. Bills appear here after they are raised against it in Zoho Books and synced from the Bills tab.
            </CardContent></Card>
        );
    }
    return <PoDetailPane po={po} />;
}