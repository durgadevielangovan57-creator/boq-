import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { XCircle, CheckCircle2, AlertTriangle, Search } from "lucide-react";
import apiFetch from "@/lib/api";

/**
 * Tells a user — inside the app — when a material they submitted (Manage Materials,
 * Generate BOM "Change Shop & Rate", supplier submissions) was APPROVED or REJECTED,
 * and why. Rejections are shown in a red pop-up plus a pulsing red chip in the header
 * until the user presses "I've read this".
 *
 * Self-contained & read-only: it only calls GET /api/my-material-submissions and keeps
 * "already read" ids in this browser's localStorage. It changes no data.
 */

type Decision = {
    id: string;
    status: "approved" | "rejected";
    materialName: string;
    shopName: string;
    rate: any;
    unit: string;
    reason: string;
    source: string;
    submittedAt: string;
};

const ackKey = (uid: string) => `matsub_decisions_read_${uid}`;
const readAck = (uid: string): Set<string> => {
    try { return new Set(JSON.parse(localStorage.getItem(ackKey(uid)) || "[]")); } catch { return new Set(); }
};
const writeAck = (uid: string, s: Set<string>) => {
    try { localStorage.setItem(ackKey(uid), JSON.stringify(Array.from(s).slice(-300))); } catch { /* ignore */ }
};

export function useMaterialDecisions(userId?: string | null) {
    const [items, setItems] = useState<Decision[]>([]);
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<"new" | "history">("new");
    const [ack, setAck] = useState<Set<string>>(new Set());
    const [loaded, setLoaded] = useState(false);

    const load = useCallback(async () => {
        if (!userId) return;
        try {
            const r = await apiFetch("/api/my-material-submissions");
            if (!r.ok) return;
            const d = await r.json();
            setItems(Array.isArray(d.submissions) ? d.submissions : []);
            setLoaded(true);
        } catch { /* silent: never disturb the page */ }
    }, [userId]);

    useEffect(() => {
        if (!userId) return;
        setAck(readAck(userId));
        load();
        const t = setInterval(load, 60000);
        const onFocus = () => load();
        window.addEventListener("focus", onFocus);
        return () => { clearInterval(t); window.removeEventListener("focus", onFocus); };
    }, [userId, load]);

    const unread = useMemo(() => items.filter((i) => !ack.has(i.id)), [items, ack]);
    const rejected = unread.filter((i) => i.status === "rejected");
    const approved = unread.filter((i) => i.status === "approved");

    // Pop up automatically ONLY ONCE per decision (remembered permanently in this browser,
    // not per tab/session). Closing it any way ("Remind me later", X, outside click) never
    // pops it up again; the bell keeps the unread count and opens the list on click.
    useEffect(() => {
        if (!userId || !loaded) return;
        const key = `matsub_popped_${userId}`;
        // First time in this browser (new port / cleared storage / first login here): every
        // decision already on record is OLD, not new — don't pop them all up. Just remember
        // them as "already announced"; the bell still shows them as unread, and anything
        // decided from now on pops up normally.
        let hasKey = false;
        try { hasKey = localStorage.getItem(key) !== null; } catch { hasKey = true; }
        if (!hasKey) {
            try { localStorage.setItem(key, JSON.stringify(items.map((i) => i.id).slice(-300))); } catch { /* ignore */ }
            return;
        }
        if (unread.length === 0) return;
        let popped = new Set<string>();
        try { popped = new Set(JSON.parse(localStorage.getItem(key) || "[]")); } catch { /* ignore */ }
        const fresh = unread.filter((i) => !popped.has(i.id));
        if (fresh.length === 0) return;
        unread.forEach((i) => popped.add(i.id));
        try { localStorage.setItem(key, JSON.stringify(Array.from(popped).slice(-300))); } catch { /* ignore */ }
        setMode("new");
        setOpen(true);
    }, [unread, userId, loaded, items]);

    // If the pop-up is showing the "New" list and nothing new is left (e.g. already read in
    // another tab), close it instead of falling back to the full history list.
    useEffect(() => {
        if (open && mode === "new" && unread.length === 0) setOpen(false);
    }, [open, mode, unread.length]);

    const markRead = () => {
        if (!userId) return;
        const next = new Set(ack);
        unread.forEach((i) => next.add(i.id));
        writeAck(userId, next);
        setAck(next);
        setOpen(false);
    };

    const openHistory = () => { setMode("history"); setOpen(true); };
    const openNew = () => { setMode("new"); setOpen(true); };
    return { items, unread, rejected, approved, open, setOpen, markRead, openHistory, openNew, mode, setMode, hasRejected: rejected.length > 0 };
}

type Api = ReturnType<typeof useMaterialDecisions>;

const PAGE = 6;

/** The pop-up: "New" = unread decisions, "History" = everything (search + Show more). */
export default function MaterialDecisionNotices({ api }: { api: Api }) {
    const { items, unread, open, setOpen, markRead, hasRejected, mode, setMode } = api;
    const [q, setQ] = useState("");
    const [shown, setShown] = useState(PAGE);

    useEffect(() => { if (open) { setQ(""); setShown(PAGE); } }, [open, mode]);
    if (!open) return null;

    const isNew = mode === "new" && unread.length > 0;
    const base = isNew ? [...unread].sort((x, y) => (x.status === y.status ? 0 : x.status === "rejected" ? -1 : 1)) : items;
    const needle = q.trim().toLowerCase();
    const list = needle
        ? base.filter((i) => `${i.materialName} ${i.shopName} ${i.reason} ${i.status}`.toLowerCase().includes(needle))
        : base;
    const visible = list.slice(0, shown);
    const red = isNew ? hasRejected : false;

    return (
        <>
            <Dialog open={open} onOpenChange={(o) => setOpen(o)}>
                <DialogContent className={`max-w-xl max-h-[85vh] overflow-hidden flex flex-col p-0 border-2 ${isNew ? (red ? "border-red-500" : "border-emerald-500") : "border-slate-300"}`}>
                    <DialogHeader className={`p-5 pb-4 text-white ${isNew ? (red ? "bg-red-600" : "bg-emerald-600") : "bg-slate-700"}`}>
                        <DialogTitle className="flex items-center gap-2 text-lg">
                            {isNew ? (red ? <AlertTriangle className="h-5 w-5" /> : <CheckCircle2 className="h-5 w-5" />) : null}
                            {isNew
                                ? (red ? "Some of your submitted materials were REJECTED" : "Your submitted materials were approved")
                                : "My material submissions - history"}
                        </DialogTitle>
                        <DialogDescription className="text-white/90">
                            {isNew
                                ? (red ? "Please read the reason, correct the rate or details, and submit again if needed." : "These are now in the price list.")
                                : "Approved and rejected decisions from the last 45 days."}
                        </DialogDescription>
                    </DialogHeader>

                    <div className="px-4 pt-3 space-y-2">
                        <div className="flex gap-2 text-xs font-bold">
                            <button type="button" onClick={() => setMode("new")} disabled={unread.length === 0}
                                className={`px-3 py-1 rounded-full border ${isNew ? "bg-slate-800 text-white" : "bg-white text-slate-600"} disabled:opacity-40`}>
                                New ({unread.length})
                            </button>
                            <button type="button" onClick={() => setMode("history")}
                                className={`px-3 py-1 rounded-full border ${!isNew ? "bg-slate-800 text-white" : "bg-white text-slate-600"}`}>
                                History ({items.length})
                            </button>
                        </div>
                        <div className="relative">
                            <Search className="h-4 w-4 text-slate-400 absolute left-2.5 top-2.5" />
                            <input
                                value={q}
                                onChange={(e) => { setQ(e.target.value); setShown(PAGE); }}
                                placeholder="Search by material, shop, reason or status..."
                                className="w-full h-9 pl-8 pr-3 text-sm border border-slate-200 rounded-md outline-none focus:ring-2 focus:ring-slate-300"
                            />
                        </div>
                    </div>

                    <div className="flex-1 overflow-auto p-4 space-y-3">
                        {visible.length === 0 && (
                            <div className="text-sm text-slate-500 text-center py-6">{needle ? "No matching submissions." : "Nothing to show yet."}</div>
                        )}
                        {visible.map((i) => (
                            <div key={i.id} className={`rounded-lg border-2 p-3 ${i.status === "rejected" ? "border-red-300 bg-red-50" : "border-emerald-300 bg-emerald-50"}`}>
                                <div className="flex items-center justify-between gap-2">
                                    <div className="font-bold text-slate-900">{i.materialName}</div>
                                    <span className={`text-[11px] font-extrabold px-2 py-0.5 rounded-full text-white ${i.status === "rejected" ? "bg-red-600" : "bg-emerald-600"}`}>
                                        {i.status === "rejected" ? "REJECTED" : "APPROVED"}
                                    </span>
                                </div>
                                <div className="text-xs text-slate-600 mt-1">
                                    {i.shopName ? <>Shop: <b>{i.shopName}</b> · </> : null}
                                    Rate: <b>₹{Number(i.rate || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}{i.unit ? ` / ${i.unit}` : ""}</b>
                                    {i.submittedAt ? <> · Submitted {new Date(i.submittedAt).toLocaleDateString()}</> : null}
                                </div>
                                {i.status === "rejected" && (
                                    <div className="mt-2 rounded-md bg-white border border-red-200 p-2 text-sm text-red-800">
                                        <span className="font-bold">Reason: </span>{i.reason || "No reason provided"}
                                    </div>
                                )}
                            </div>
                        ))}
                        {list.length > shown && (
                            <button type="button" onClick={() => setShown((n) => n + PAGE)}
                                className="w-full py-2 text-sm font-bold text-blue-600 hover:underline">
                                Show more ({list.length - shown} more)
                            </button>
                        )}
                    </div>

                    <DialogFooter className="p-4 border-t bg-slate-50">
                        {isNew ? (
                            <>
                                <Button variant="outline" onClick={() => setOpen(false)}>Remind me later</Button>
                                <Button className={red ? "bg-red-600 hover:bg-red-700 text-white font-bold" : "bg-emerald-600 hover:bg-emerald-700 text-white font-bold"} onClick={markRead}>
                                    I've read this
                                </Button>
                            </>
                        ) : (
                            <Button variant="outline" onClick={() => setOpen(false)}>Close</Button>
                        )}
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}