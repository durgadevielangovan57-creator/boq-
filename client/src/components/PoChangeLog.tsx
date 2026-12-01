import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loader2, ListChecks } from "lucide-react";
import apiFetch from "@/lib/api";
import { CHANGE_LABEL, cleanReason } from "@/lib/poChanges";
import { PoHistoryDialog } from "@/components/PoHistoryDialog";

// Presentation helpers for Purchase Order change logs. They only READ the
// existing data (purchase_orders.approval_comments and po_change_history) -
// nothing about how change logs are stored or written is changed.

const num = (v: any) => (v == null || v === "" ? "-" : Number(v).toLocaleString("en-IN", { maximumFractionDigits: 3 }));
const money = (v: any) => (v == null || v === "" ? "-" : `₹${Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

const COLOR: Record<string, string> = {
    item_added: "bg-green-50 text-green-700 border-green-200",
    item_removed: "bg-red-50 text-red-700 border-red-200",
    qty_increased: "bg-amber-50 text-amber-700 border-amber-200",
    qty_decreased: "bg-blue-50 text-blue-700 border-blue-200",
    rate_changed: "bg-purple-50 text-purple-700 border-purple-200",
};
const ROW_BG: Record<string, string> = {
    item_added: "bg-green-50/40",
    item_removed: "bg-red-50/40",
    qty_increased: "bg-amber-50/40",
    qty_decreased: "bg-blue-50/40",
    rate_changed: "bg-purple-50/40",
};

// ── Parsing of the text note ("reason...\n\nChange Log:\n- item: Qty changed ...") ──
export type NoteLine = { kind: "added" | "removed" | "qty" | "rate" | "other"; text: string };

export function parseChangeNote(text?: string | null): { reasonLines: string[]; changeLines: NoteLine[] } {
    const lines = String(text ?? "").split(/\r?\n/);
    const reasonLines: string[] = [];
    const changeLines: NoteLine[] = [];
    let inLog = false;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (/^change log:?$/i.test(line)) { inLog = true; continue; }
        if (!inLog) { reasonLines.push(line); continue; }
        const body = line.replace(/^[-•]\s*/, "");
        const kind: NoteLine["kind"] = /^added new item/i.test(body) ? "added"
            : /^removed item/i.test(body) ? "removed"
                : /qty changed/i.test(body) ? "qty"
                    : /rate changed/i.test(body) ? "rate"
                        : "other";
        changeLines.push({ kind, text: body });
    }
    return { reasonLines, changeLines };
}

const KIND_BADGE: Record<NoteLine["kind"], { label: string; cls: string }> = {
    added: { label: "Item added", cls: COLOR.item_added },
    removed: { label: "Item removed", cls: COLOR.item_removed },
    qty: { label: "Qty changed", cls: COLOR.qty_increased },
    rate: { label: "Rate changed", cls: COLOR.rate_changed },
    other: { label: "Change", cls: "bg-slate-50 text-slate-700 border-slate-200" },
};

// ── Loading the structured history for ONE PO ────────────────────────────
export type PoChangeData = { rows: any[]; note: string; has: boolean };

/** Changes made in THIS version of the PO + its text note. `has` = anything to review. */
export async function fetchPoChanges(poId: string, noteIn?: string | null): Promise<PoChangeData> {
    let rows: any[] = [];
    let note = noteIn ?? "";
    try {
        const r = await apiFetch(`/api/purchase-orders/${poId}/change-history`);
        if (r.ok) {
            const d = await r.json();
            rows = (d.history || []).filter((h: any) => String(h.po_id) === String(poId));
        }
    } catch { /* history is optional */ }
    if (noteIn === undefined) {
        try {
            const r = await apiFetch(`/api/purchase-orders/${poId}`);
            if (r.ok) note = (await r.json())?.purchaseOrder?.approval_comments || "";
        } catch { /* note is optional */ }
    }
    const has = rows.length > 0 || parseChangeNote(note).changeLines.length > 0;
    return { rows, note, has };
}

const shortDetail = (r: any) => {
    switch (r.change_type) {
        case "item_added": return `Qty ${num(r.new_qty)} @ ${money(r.new_rate)}`;
        case "item_removed": return `was Qty ${num(r.old_qty)} @ ${money(r.old_rate)}`;
        case "rate_changed": return `${money(r.old_rate)} → ${money(r.new_rate)}`;
        default: return `Qty ${num(r.old_qty)} → ${num(r.new_qty)}`;
    }
};

// ── Highlighted table of structured change rows ───────────────────────────
export function PoChangeRows({ rows, showReason = true, showPo = false }: { rows: any[]; showReason?: boolean; showPo?: boolean }) {
    return (
        <div className="overflow-auto border rounded-md">
            <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                    <tr>
                        {showPo && <th className="p-2">PO No.</th>}
                        <th className="p-2">Item</th>
                        <th className="p-2">Change</th>
                        <th className="p-2 text-right">Qty</th>
                        <th className="p-2 text-right">Rate</th>
                        <th className="p-2 text-right">Amount</th>
                        {showReason && <th className="p-2">Reason</th>}
                        <th className="p-2">By / When</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((r) => {
                        const dAmt = r.new_amount != null || r.old_amount != null ? Number(r.new_amount || 0) - Number(r.old_amount || 0) : null;
                        return (
                            <tr key={r.id} className={`border-t align-top ${ROW_BG[r.change_type] || ""}`}>
                                {showPo && <td className="p-2 whitespace-nowrap font-medium">{r.po_number}</td>}
                                <td className="p-2 font-medium">{r.item_name}</td>
                                <td className="p-2">
                                    <Badge variant="outline" className={`text-[10px] ${COLOR[r.change_type] || ""}`}>{CHANGE_LABEL[r.change_type] || r.change_type}</Badge>
                                </td>
                                <td className="p-2 text-right whitespace-nowrap">
                                    {r.change_type === "item_added" ? <span className="text-green-700 font-semibold">+{num(r.new_qty)}</span>
                                        : r.change_type === "item_removed" ? <span className="text-red-700 font-semibold line-through">{num(r.old_qty)}</span>
                                            : <>{num(r.old_qty)} → <span className="font-semibold">{num(r.new_qty)}</span></>}
                                </td>
                                <td className="p-2 text-right whitespace-nowrap">
                                    {r.change_type === "item_added" ? money(r.new_rate)
                                        : r.change_type === "item_removed" ? <span className="line-through text-red-700">{money(r.old_rate)}</span>
                                            : Number(r.old_rate) !== Number(r.new_rate)
                                                ? <>{money(r.old_rate)} → <span className="font-semibold">{money(r.new_rate)}</span></>
                                                : money(r.new_rate)}
                                </td>
                                <td className="p-2 text-right whitespace-nowrap">
                                    {money(r.old_amount)} → <span className="font-semibold">{money(r.new_amount)}</span>
                                    {dAmt !== null && dAmt !== 0 && (
                                        <div className={`text-[11px] font-semibold ${dAmt > 0 ? "text-red-600" : "text-green-600"}`}>
                                            {dAmt > 0 ? "+" : "-"}{money(Math.abs(dAmt))}
                                        </div>
                                    )}
                                </td>
                                {showReason && <td className="p-2 text-xs max-w-[240px] whitespace-pre-line">{cleanReason(r.reason) || <span className="text-slate-400">-</span>}</td>}
                                <td className="p-2 text-xs whitespace-nowrap">
                                    {r.changed_by_name || "-"}
                                    <div className="text-slate-500">{r.changed_at ? new Date(r.changed_at).toLocaleString("en-IN") : ""}</div>
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

function NoteChanges({ note }: { note: string }) {
    const { reasonLines, changeLines } = parseChangeNote(note);
    if (!reasonLines.length && !changeLines.length) return null;
    return (
        <div className="space-y-2">
            {reasonLines.length > 0 && (
                <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 whitespace-pre-wrap">
                    <div className="text-[11px] font-bold uppercase tracking-wide text-amber-700 mb-1">Note / reason</div>
                    {reasonLines.join("\n")}
                </div>
            )}
            {changeLines.length > 0 && (
                <ul className="space-y-1.5">
                    {changeLines.map((l, i) => (
                        <li key={i} className="flex items-start gap-2 text-sm">
                            <Badge variant="outline" className={`text-[10px] shrink-0 mt-0.5 ${KIND_BADGE[l.kind].cls}`}>{KIND_BADGE[l.kind].label}</Badge>
                            <span>{l.text}</span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/**
 * What the admin reviews before approving: every change made in this version of
 * the PO (highlighted), the text note, and a link to the complete history of
 * all earlier versions. Can be handed data it already loaded via `data`.
 */
export function PoApprovalChanges({ poId, note, data, compact = false, previewCount = 3 }: { poId: string; note?: string | null; data?: PoChangeData | null; compact?: boolean; previewCount?: number }) {
    const [loaded, setLoaded] = useState<PoChangeData | null>(data ?? null);
    const [loading, setLoading] = useState(!data);
    const [showAll, setShowAll] = useState(false);
    const [showHistory, setShowHistory] = useState(false);

    useEffect(() => {
        if (data) { setLoaded(data); setLoading(false); return; }
        let live = true;
        setLoading(true);
        fetchPoChanges(poId, note).then((d) => { if (live) { setLoaded(d); setLoading(false); } });
        return () => { live = false; };
    }, [poId, note, data]);

    if (loading) return <div className="flex items-center gap-2 text-sm text-muted-foreground py-3"><Loader2 className="h-4 w-4 animate-spin" /> Loading changes...</div>;
    if (!loaded) return null;
    if (!loaded.has) {
        // No item changes, but there may still be a plain note / reason on the PO.
        return String(loaded.note || "").trim()
            ? <NoteChanges note={loaded.note} />
            : <p className="text-sm text-muted-foreground py-2">No changes recorded for this Purchase Order.</p>;
    }

    if (compact) {
        const rows = loaded.rows;
        const noteLines = parseChangeNote(loaded.note).changeLines;
        const count = rows.length || noteLines.length;
        const net = rows.reduce((a, r) => a + (Number(r.new_amount || 0) - Number(r.old_amount || 0)), 0);
        const tally: Record<string, number> = {};
        rows.forEach((r) => { tally[r.change_type] = (tally[r.change_type] || 0) + 1; });
        const shownRows = rows.slice(0, previewCount);
        const shownNote = rows.length === 0 ? noteLines.slice(0, previewCount) : [];
        return (
            <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="font-semibold text-slate-700">{count} change{count === 1 ? "" : "s"}</span>
                    {Object.entries(tally).map(([k, n]) => (
                        <Badge key={k} variant="outline" className={`text-[10px] ${COLOR[k] || ""}`}>{n} {CHANGE_LABEL[k] || k}</Badge>
                    ))}
                    {rows.length > 0 && net !== 0 && (
                        <span className={`ml-1 font-semibold ${net > 0 ? "text-red-600" : "text-green-600"}`}>
                            Net amount {net > 0 ? "+" : "-"}{money(Math.abs(net))}
                        </span>
                    )}
                </div>
                <ul className="space-y-1">
                    {shownRows.map((r) => (
                        <li key={r.id} className="flex items-center gap-2 text-sm">
                            <Badge variant="outline" className={`text-[10px] shrink-0 ${COLOR[r.change_type] || ""}`}>{CHANGE_LABEL[r.change_type] || r.change_type}</Badge>
                            <span className="font-medium truncate">{r.item_name}</span>
                            <span className="text-xs text-slate-500 whitespace-nowrap">{shortDetail(r)}</span>
                        </li>
                    ))}
                    {shownNote.map((l, i) => (
                        <li key={i} className="flex items-center gap-2 text-sm">
                            <Badge variant="outline" className={`text-[10px] shrink-0 ${KIND_BADGE[l.kind].cls}`}>{KIND_BADGE[l.kind].label}</Badge>
                            <span className="truncate">{l.text}</span>
                        </li>
                    ))}
                </ul>
                <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setShowAll(true)}>
                    <ListChecks className="h-3.5 w-3.5 mr-1.5" />
                    {count > previewCount ? `View all ${count} changes` : "View change details"}
                </Button>
                <Dialog open={showAll} onOpenChange={setShowAll}>
                    <DialogContent className="max-w-5xl max-h-[88vh] overflow-hidden flex flex-col">
                        <DialogHeader>
                            <DialogTitle>Changes in this Purchase Order</DialogTitle>
                            <DialogDescription>Every change made in this version, with the reason given.</DialogDescription>
                        </DialogHeader>
                        <div className="overflow-auto flex-1 space-y-4 pr-1">
                            {rows.length > 0 && <PoChangeRows rows={rows} />}
                            {rows.length === 0 && <NoteChanges note={loaded.note} />}
                            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setShowHistory(true)}>
                                <ListChecks className="h-3.5 w-3.5 mr-1.5" /> View complete history (all versions)
                            </Button>
                        </div>
                    </DialogContent>
                </Dialog>
                <PoHistoryDialog open={showHistory} onOpenChange={setShowHistory} poId={poId} title="Complete PO Change History" />
            </div>
        );
    }

    return (
        <div className="space-y-3">
            {loaded.rows.length > 0 && <PoChangeRows rows={loaded.rows} />}
            {loaded.rows.length === 0 ? <NoteChanges note={loaded.note} /> : null}
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setShowAll(true)}>
                <ListChecks className="h-3.5 w-3.5 mr-1.5" /> View complete history (all versions)
            </Button>
            <PoHistoryDialog open={showAll} onOpenChange={setShowAll} poId={poId} title="Complete PO Change History" />
        </div>
    );
}

/** Compact note: a few lines + "View Full Change Log". */
export function PoChangeLogPreview({ text, poId, previewLines = 3 }: { text: string; poId: string; previewLines?: number }) {
    const [open, setOpen] = useState(false);
    const lines = String(text || "").split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
    const long = lines.length > previewLines;
    const shown = long ? lines.slice(0, previewLines) : lines;
    return (
        <div>
            <div className="text-sm text-amber-700 whitespace-pre-wrap break-words">{shown.join("\n")}{long ? " …" : ""}</div>
            {(long || lines.some((l) => /^change log:?$/i.test(l.trim()))) && (
                <Button
                    variant="link"
                    size="sm"
                    className="h-auto p-0 mt-1 text-xs font-semibold text-amber-800 hover:text-amber-950"
                    onClick={() => setOpen(true)}
                >
                    View Full Change Log{long ? ` (+${lines.length - previewLines} more lines)` : ""}
                </Button>
            )}
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-w-4xl max-h-[85vh] overflow-hidden flex flex-col">
                    <DialogHeader>
                        <DialogTitle>Full Change Log</DialogTitle>
                        <DialogDescription>Everything recorded for this Purchase Order, with the reason given for each change.</DialogDescription>
                    </DialogHeader>
                    <div className="overflow-auto flex-1 space-y-4 pr-1">
                        <FullStructuredHistory poId={poId} note={text} />
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}

function FullStructuredHistory({ poId, note }: { poId: string; note: string }) {
    const [rows, setRows] = useState<any[] | null>(null);
    useEffect(() => {
        let live = true;
        apiFetch(`/api/purchase-orders/${poId}/change-history`)
            .then((r) => (r.ok ? r.json() : { history: [] }))
            .then((d) => { if (live) setRows(d.history || []); })
            .catch(() => { if (live) setRows([]); });
        return () => { live = false; };
    }, [poId]);
    if (rows === null) return <div className="flex items-center gap-2 text-sm text-muted-foreground py-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading...</div>;
    // The saved note repeats the same reasons and change list as the item rows, so it is
    // only shown when there are no item rows to show instead.
    if (rows.length === 0) return <NoteChanges note={note} />;
    return <PoChangeRows rows={rows} showPo />;
}