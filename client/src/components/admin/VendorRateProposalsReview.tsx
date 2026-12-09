import { useCallback, useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { AlertTriangle, ChevronDown, ChevronUp, Inbox, Loader2, TrendingDown, TrendingUp } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, getJSON } from "@/lib/api";
import { useData } from "@/lib/store";

/**
 * Vendor-submitted rate proposals: review, "Update" (approve) or reject, plus
 * the history of decided proposals. Used on the Admin and Purchase dashboards.
 * A proposal never changes a material's rate until someone clicks Update here.
 */

interface Proposal {
    id: string;
    shop_id: string;
    shop_name: string | null;
    vendor_name: string | null;
    vendor_note: string | null;
    material_name: string | null;
    material_code: string | null;
    unit: string | null;
    status: string;
    submitted_base_rate: string | number | null;
    proposed_rate: string | number | null;
    submitted_at: string | null;
    reviewed_by: string | null;
    reviewed_at: string | null;
    old_rate: string | number | null;
    review_note: string | null;
    current_rate: string | number | null;
}

const inr = (v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === "") return "—";
    const n = Number(v);
    return Number.isNaN(n) ? "—" : `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtDate = (v: string | null) => {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : format(d, "dd MMM yyyy, hh:mm a");
};
const isStale = (p: Proposal) =>
    p.current_rate !== null && p.submitted_base_rate !== null && Math.abs(Number(p.current_rate) - Number(p.submitted_base_rate)) > 0.004;

function Change({ from, to }: { from: string | number | null; to: string | number | null }) {
    const a = Number(from);
    const b = Number(to);
    if (!a || Number.isNaN(a) || Number.isNaN(b) || Math.abs(b - a) < 0.005) return <span className="text-xs text-muted-foreground">no change</span>;
    const pct = ((b - a) / a) * 100;
    const up = pct > 0;
    return (
        <span className={`inline-flex items-center gap-1 text-xs font-medium ${up ? "text-red-600" : "text-green-600"}`}>
            {up ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
            {up ? "+" : ""}
            {pct.toFixed(1)}%
        </span>
    );
}

export function VendorRateProposalsReview({ defaultOpen = false, canReview = true }: { defaultOpen?: boolean; canReview?: boolean }) {
    const { toast } = useToast();
    const { refreshMaterials } = useData();
    const [open, setOpen] = useState(defaultOpen);
    const [view, setView] = useState<"pending" | "history">("pending");
    const [items, setItems] = useState<Proposal[]>([]);
    const [pendingCount, setPendingCount] = useState(0);
    const [loading, setLoading] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [busyId, setBusyId] = useState<string | null>(null);
    const [staleRow, setStaleRow] = useState<Proposal | null>(null);
    const [rejectRow, setRejectRow] = useState<Proposal | null>(null);
    const [rejectNote, setRejectNote] = useState("");
    const [bulkBusy, setBulkBusy] = useState(false);

    // badge count without opening the panel
    const loadCount = useCallback(async () => {
        try {
            const d: any = await getJSON("/api/vendor-rate-requests/pending-count");
            setPendingCount(Number(d?.pending_count) || 0);
        } catch {
            /* badge only */
        }
    }, []);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const d: any = await getJSON(`/api/vendor-rate-requests/proposals?view=${view}`);
            setItems(Array.isArray(d?.items) ? d.items : []);
            setPendingCount(Number(d?.pending_count) || 0);
            setSelected(new Set());
        } catch (e: any) {
            toast({ title: "Could not load vendor rate proposals", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setLoading(false);
        }
    }, [view, toast]);

    useEffect(() => {
        loadCount();
    }, [loadCount]);
    useEffect(() => {
        if (open) load();
    }, [open, load]);

    const approve = async (p: Proposal, confirmStale = false) => {
        setBusyId(p.id);
        try {
            const res = await apiFetch(`/api/vendor-rate-requests/${p.id}/approve`, {
                method: "POST",
                body: JSON.stringify({ expected_rate: Number(p.proposed_rate), confirm_stale: confirmStale }),
            });
            const d = await res.json().catch(() => ({}));
            if (res.status === 409 && d?.stale) {
                setStaleRow(p);
                await load();
                return;
            }
            if (!res.ok) throw new Error(d?.message || "Update failed");
            toast({ title: "Rate updated", description: `${p.material_name}: ${inr(d.old_rate)} to ${inr(d.new_rate)}` });
            setStaleRow(null);
            refreshMaterials();
            await load();
        } catch (e: any) {
            toast({ title: "Could not update rate", description: e?.message || "Please try again", variant: "destructive" });
            await load();
        } finally {
            setBusyId(null);
        }
    };

    const reject = async () => {
        if (!rejectRow) return;
        setBusyId(rejectRow.id);
        try {
            const res = await apiFetch(`/api/vendor-rate-requests/${rejectRow.id}/reject`, { method: "POST", body: JSON.stringify({ note: rejectNote.trim() }) });
            if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || "Failed");
            toast({ title: "Proposal rejected", description: "The material's rate was not changed." });
            setRejectRow(null);
            setRejectNote("");
            await load();
        } catch (e: any) {
            toast({ title: "Could not reject", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setBusyId(null);
        }
    };

    const approveSelected = async () => {
        const rows = items.filter((p) => selected.has(p.id));
        if (!rows.length) return;
        setBulkBusy(true);
        try {
            const res = await apiFetch(`/api/vendor-rate-requests/approve-bulk`, {
                method: "POST",
                body: JSON.stringify({ items: rows.map((p) => ({ id: p.id, expected_rate: Number(p.proposed_rate) })) }),
            });
            const d = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(d?.message || "Failed");
            const skipped = (d.results || []).filter((r: any) => !r.ok).length;
            toast({
                title: `${d.updated} ${d.updated === 1 ? "rate" : "rates"} updated`,
                description: skipped ? `${skipped} skipped (rate changed since submission or already handled). Review them one by one.` : undefined,
            });
            if (d.updated) refreshMaterials();
            await load();
        } catch (e: any) {
            toast({ title: "Bulk update failed", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setBulkBusy(false);
        }
    };

    const allSelected = useMemo(() => items.length > 0 && items.every((p) => selected.has(p.id)), [items, selected]);

    return (
        <Card id="vendor-rate-proposals-section" className="p-4 scroll-mt-24">
            <button type="button" onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between gap-3 text-left">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="h-9 w-9 rounded-lg bg-emerald-100 flex items-center justify-center shrink-0">
                        <Inbox className="h-5 w-5 text-emerald-700" />
                    </div>
                    <div className="min-w-0">
                        <p className="font-semibold text-sm leading-tight">Vendor Rate Proposals</p>
                        <p className="text-xs text-muted-foreground truncate">Rates submitted by vendors through shared links, waiting for your approval</p>
                    </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    {pendingCount > 0 && <Badge className="bg-emerald-100 text-emerald-800 border border-emerald-300 hover:bg-emerald-100">{pendingCount} to review</Badge>}
                    {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                </div>
            </button>

            {open && (
                <div className="mt-4 space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                        {(["pending", "history"] as const).map((v) => (
                            <button
                                key={v}
                                type="button"
                                onClick={() => setView(v)}
                                className={`px-3 py-1.5 rounded-full border text-xs font-medium transition-colors ${view === v ? "bg-emerald-600 text-white border-emerald-600" : "bg-white hover:bg-slate-50 text-slate-700"}`}
                            >
                                {v === "pending" ? `Waiting for review (${pendingCount})` : "Rate change history"}
                            </button>
                        ))}
                        {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                        {view === "pending" && canReview && selected.size > 0 && (
                            <Button size="sm" className="ml-auto h-8" onClick={approveSelected} disabled={bulkBusy}>
                                {bulkBusy && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
                                Update {selected.size} selected
                            </Button>
                        )}
                    </div>

                    <div className="overflow-x-auto border rounded-lg">
                        {view === "pending" ? (
                            <table className="w-full text-sm">
                                <thead className="bg-slate-50 text-xs text-slate-600">
                                    <tr>
                                        {canReview && (
                                            <th className="w-8 px-3 py-2">
                                                <Checkbox
                                                    checked={allSelected}
                                                    onCheckedChange={(c) => setSelected(c ? new Set(items.map((p) => p.id)) : new Set())}
                                                    aria-label="Select all"
                                                />
                                            </th>
                                        )}
                                        <th className="text-left px-3 py-2 font-semibold">Vendor</th>
                                        <th className="text-left px-3 py-2 font-semibold">Material</th>
                                        <th className="text-right px-3 py-2 font-semibold">Current Rate</th>
                                        <th className="text-right px-3 py-2 font-semibold">Proposed Rate</th>
                                        <th className="text-left px-3 py-2 font-semibold">Change</th>
                                        <th className="text-left px-3 py-2 font-semibold">Submitted</th>
                                        {canReview && <th className="text-right px-3 py-2 font-semibold">Actions</th>}
                                    </tr>
                                </thead>
                                <tbody>
                                    {items.length === 0 && !loading && (
                                        <tr>
                                            <td colSpan={8} className="text-center text-muted-foreground py-8">No vendor proposals are waiting for review.</td>
                                        </tr>
                                    )}
                                    {items.map((p) => (
                                        <tr key={p.id} className={`border-t ${isStale(p) ? "bg-amber-50" : ""}`}>
                                            {canReview && (
                                                <td className="px-3 py-2">
                                                    <Checkbox
                                                        checked={selected.has(p.id)}
                                                        onCheckedChange={(c) =>
                                                            setSelected((s) => {
                                                                const n = new Set(s);
                                                                if (c) n.add(p.id); else n.delete(p.id);
                                                                return n;
                                                            })
                                                        }
                                                        aria-label={`Select ${p.material_name}`}
                                                    />
                                                </td>
                                            )}
                                            <td className="px-3 py-2">
                                                <div className="font-medium leading-tight">{p.shop_name || "—"}</div>
                                                {p.vendor_name && p.vendor_name !== p.shop_name && <div className="text-xs text-muted-foreground">by {p.vendor_name}</div>}
                                                {p.vendor_note && <div className="text-xs text-muted-foreground max-w-[220px] truncate" title={p.vendor_note}>“{p.vendor_note}”</div>}
                                            </td>
                                            <td className="px-3 py-2">
                                                <div className="leading-tight">{p.material_name}</div>
                                                <div className="text-xs text-muted-foreground">{[p.material_code, p.unit].filter(Boolean).join(" • ")}</div>
                                            </td>
                                            <td className="px-3 py-2 text-right">
                                                {inr(p.current_rate)}
                                                {isStale(p) && (
                                                    <div className="text-xs text-amber-700 inline-flex items-center gap-1 justify-end">
                                                        <AlertTriangle className="h-3 w-3" /> was {inr(p.submitted_base_rate)} when submitted
                                                    </div>
                                                )}
                                            </td>
                                            <td className="px-3 py-2 text-right font-semibold">{inr(p.proposed_rate)}</td>
                                            <td className="px-3 py-2"><Change from={p.current_rate} to={p.proposed_rate} /></td>
                                            <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">{fmtDate(p.submitted_at)}</td>
                                            {canReview && (
                                                <td className="px-3 py-2 text-right whitespace-nowrap">
                                                    <Button
                                                        size="sm"
                                                        className="h-8 mr-1"
                                                        disabled={busyId === p.id}
                                                        onClick={() => (isStale(p) ? setStaleRow(p) : approve(p))}
                                                    >
                                                        {busyId === p.id && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
                                                        Update
                                                    </Button>
                                                    <Button size="sm" variant="outline" className="h-8" disabled={busyId === p.id} onClick={() => { setRejectRow(p); setRejectNote(""); }}>
                                                        Reject
                                                    </Button>
                                                </td>
                                            )}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        ) : (
                            <table className="w-full text-sm">
                                <thead className="bg-slate-50 text-xs text-slate-600">
                                    <tr>
                                        <th className="text-left px-3 py-2 font-semibold">Date</th>
                                        <th className="text-left px-3 py-2 font-semibold">Vendor</th>
                                        <th className="text-left px-3 py-2 font-semibold">Material</th>
                                        <th className="text-right px-3 py-2 font-semibold">Old Rate</th>
                                        <th className="text-right px-3 py-2 font-semibold">New Rate</th>
                                        <th className="text-left px-3 py-2 font-semibold">Outcome</th>
                                        <th className="text-left px-3 py-2 font-semibold">By</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {items.length === 0 && !loading && (
                                        <tr>
                                            <td colSpan={7} className="text-center text-muted-foreground py-8">No vendor rate changes yet.</td>
                                        </tr>
                                    )}
                                    {items.map((p) => (
                                        <tr key={p.id} className="border-t">
                                            <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">{fmtDate(p.reviewed_at)}</td>
                                            <td className="px-3 py-2">{p.shop_name || "—"}</td>
                                            <td className="px-3 py-2">
                                                <div className="leading-tight">{p.material_name}</div>
                                                <div className="text-xs text-muted-foreground">{p.material_code}</div>
                                            </td>
                                            <td className="px-3 py-2 text-right">{p.status === "approved" ? inr(p.old_rate) : "—"}</td>
                                            <td className="px-3 py-2 text-right font-semibold">{inr(p.proposed_rate)}</td>
                                            <td className="px-3 py-2">
                                                {p.status === "approved" ? (
                                                    <Badge className="bg-green-100 text-green-800 border-green-200 hover:bg-green-100">Rate updated</Badge>
                                                ) : (
                                                    <Badge className="bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-100" title={p.review_note || undefined}>Rejected</Badge>
                                                )}
                                            </td>
                                            <td className="px-3 py-2 text-xs text-muted-foreground">{p.reviewed_by || "—"}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    </div>
                    {view === "history" && (
                        <p className="text-xs text-muted-foreground">
                            Every approved change is also recorded in each material's price history (Material Price Validity → History).
                        </p>
                    )}
                </div>
            )}

            {/* stale-rate confirmation */}
            <Dialog open={!!staleRow} onOpenChange={(o) => !o && setStaleRow(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Rate changed since the vendor submitted</DialogTitle>
                        <DialogDescription>
                            {staleRow?.material_name}: the vendor saw {inr(staleRow?.submitted_base_rate)}, but the current rate is now {inr(staleRow?.current_rate)}.
                            Updating will set the rate to {inr(staleRow?.proposed_rate)}.
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setStaleRow(null)}>Cancel</Button>
                        <Button onClick={() => staleRow && approve(staleRow, true)} disabled={busyId === staleRow?.id}>Update anyway</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* reject */}
            <Dialog open={!!rejectRow} onOpenChange={(o) => !o && setRejectRow(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Reject this proposal?</DialogTitle>
                        <DialogDescription>
                            {rejectRow?.material_name} stays at {inr(rejectRow?.current_rate)}. The vendor's proposed {inr(rejectRow?.proposed_rate)} is not applied.
                        </DialogDescription>
                    </DialogHeader>
                    <Input value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} placeholder="Reason (optional)" maxLength={500} />
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setRejectRow(null)}>Cancel</Button>
                        <Button variant="destructive" onClick={reject} disabled={busyId === rejectRow?.id}>Reject</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </Card>
    );
}

export default VendorRateProposalsReview;