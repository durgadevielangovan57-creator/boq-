import { useEffect, useMemo, useState } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CheckCircle2, Clock, Loader2, Lock, Search, TrendingDown, TrendingUp } from "lucide-react";
import apiFetch from "@/lib/api";

/**
 * Public page (no login, no sidebar): {app}/vendor-rates/:token
 * The vendor sees only the materials selected for them with the current rate,
 * types the new rate they propose and submits. Nothing here changes any rate:
 * the proposals wait for internal approval.
 */

type Item = {
    id: string;
    material_name: string;
    material_code: string | null;
    unit: string | null;
    category: string | null;
    current_rate: string | number | null;
    proposed_rate: string | number | null;
    status: "pending" | "submitted" | "approved" | "rejected" | "cancelled";
};

const inr = (v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === "") return "—";
    const n = Number(v);
    return Number.isNaN(n) ? "—" : `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const parseRate = (v: string): number | null => {
    const s = v.replace(/[₹,\s]/g, "");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
};

const isEditable = (s: Item["status"]) => s === "pending" || s === "submitted";

export default function PublicVendorRateUpdate() {
    const { token } = useParams<{ token: string }>();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [shopName, setShopName] = useState("");
    const [expiresAt, setExpiresAt] = useState<string | null>(null);
    const [expired, setExpired] = useState(false);
    const [items, setItems] = useState<Item[]>([]);
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [vendorName, setVendorName] = useState("");
    const [note, setNote] = useState("");
    const [search, setSearch] = useState("");
    const [reviewOpen, setReviewOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState("");
    const [doneCount, setDoneCount] = useState<number | null>(null);

    const load = async () => {
        setLoading(true);
        setError("");
        try {
            const res = await apiFetch(`/api/public/vendor-rates/${token}`);
            const d = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(d?.message || "This link is invalid or has expired.");
            setShopName(d.shop_name || "");
            setExpiresAt(d.expires_at || null);
            setExpired(!!d.expired);
            setVendorName((prev) => prev || d.vendor_name || d.shop_name || "");
            setNote((prev) => prev || d.vendor_note || "");
            const list: Item[] = d.items || [];
            setItems(list);
            const dr: Record<string, string> = {};
            list.forEach((it) => {
                if (it.status === "submitted" && it.proposed_rate !== null) dr[it.id] = String(Number(it.proposed_rate));
            });
            setDrafts(dr);
        } catch (e: any) {
            setError(e?.message || "This link is invalid or has expired.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        load();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [token]);

    const visible = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return items;
        return items.filter((i) => `${i.material_name} ${i.material_code || ""} ${i.category || ""}`.toLowerCase().includes(q));
    }, [items, search]);

    // rows whose rate the vendor typed and that differ from what is already on record
    const changes = useMemo(() => {
        return items
            .filter((it) => isEditable(it.status))
            .map((it) => {
                const raw = drafts[it.id];
                const rate = raw === undefined ? null : parseRate(raw);
                const already = it.status === "submitted" && it.proposed_rate !== null ? Number(it.proposed_rate) : null;
                return { it, rate, raw, already };
            })
            .filter((r) => r.rate !== null && (r.already === null || Math.abs((r.rate as number) - r.already) > 0.004));
    }, [items, drafts]);

    const invalidCount = useMemo(
        () => items.filter((it) => isEditable(it.status) && drafts[it.id] !== undefined && drafts[it.id].trim() !== "" && parseRate(drafts[it.id]) === null).length,
        [items, drafts],
    );

    const submit = async () => {
        setSubmitting(true);
        setSubmitError("");
        try {
            const res = await apiFetch(`/api/public/vendor-rates/${token}/submit`, {
                method: "POST",
                body: JSON.stringify({
                    vendor_name: vendorName.trim(),
                    note: note.trim(),
                    rates: changes.map((c) => ({ id: c.it.id, rate: c.rate })),
                }),
            });
            const d = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(d?.message || "Could not submit. Please try again.");
            setDoneCount(d.saved ?? changes.length);
            setReviewOpen(false);
            await load();
        } catch (e: any) {
            setSubmitError(e?.message || "Could not submit. Please try again.");
        } finally {
            setSubmitting(false);
        }
    };

    if (loading && items.length === 0) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50">
                <Loader2 className="h-8 w-8 animate-spin text-slate-400" />
            </div>
        );
    }

    if (error) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
                <div className="max-w-sm text-center space-y-2">
                    <Lock className="h-8 w-8 mx-auto text-slate-400" />
                    <h1 className="text-lg font-semibold text-slate-900">Link not available</h1>
                    <p className="text-sm text-slate-600">{error}</p>
                    <p className="text-sm text-slate-500">Please ask the sender for a new link.</p>
                </div>
            </div>
        );
    }

    const canSubmit = !expired && changes.length > 0 && invalidCount === 0 && vendorName.trim().length > 0;
    const anyEditable = items.some((i) => isEditable(i.status));

    return (
        <div className="min-h-screen bg-slate-50 pb-28">
            <header className="bg-white border-b">
                <div className="max-w-3xl mx-auto px-4 py-4">
                    <p className="text-xs text-slate-500">Rate update request</p>
                    <h1 className="text-xl font-semibold text-slate-900">{shopName || "Vendor"}</h1>
                    <p className="text-sm text-slate-600 mt-1">
                        Enter the new rate for each material you want to change and submit. Leave a material blank to keep its current rate.
                        Your rates are reviewed by our purchase team before they take effect.
                    </p>
                    {expiresAt && (
                        <p className="text-xs text-slate-500 mt-2 inline-flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {expired ? "This link has expired." : `Link valid until ${new Date(expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`}
                        </p>
                    )}
                </div>
            </header>

            <main className="max-w-3xl mx-auto px-4 py-4 space-y-4">
                {doneCount !== null && (
                    <div className="rounded-lg border border-green-200 bg-green-50 p-3 flex gap-2 text-sm text-green-900">
                        <CheckCircle2 className="h-5 w-5 shrink-0 text-green-600" />
                        <div>
                            <p className="font-medium">Thank you. {doneCount} new {doneCount === 1 ? "rate was" : "rates were"} sent for review.</p>
                            <p className="text-green-800">You can change a rate below and submit again until it is reviewed.</p>
                        </div>
                    </div>
                )}

                {expired && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                        This link has expired, so rates can no longer be submitted. Please ask for a new link.
                    </div>
                )}

                {!expired && !anyEditable && (
                    <div className="rounded-lg border bg-white p-3 text-sm text-slate-700">All rates on this link have been reviewed. There is nothing more to submit.</div>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                        <Label htmlFor="vendor-name">Your name / company</Label>
                        <Input id="vendor-name" value={vendorName} onChange={(e) => setVendorName(e.target.value)} maxLength={150} disabled={expired} />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="vendor-note">Note (optional)</Label>
                        <Input id="vendor-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="e.g. valid for 30 days" disabled={expired} />
                    </div>
                </div>

                <div className="relative">
                    <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search materials" className="pl-9 bg-white" />
                </div>

                <ul className="space-y-2">
                    {visible.length === 0 && <li className="text-center text-sm text-slate-500 py-8">No materials match your search.</li>}
                    {visible.map((it) => {
                        const editable = !expired && isEditable(it.status);
                        const draft = drafts[it.id] ?? "";
                        const parsed = parseRate(draft);
                        const bad = draft.trim() !== "" && parsed === null;
                        const cur = Number(it.current_rate);
                        const pct = parsed !== null && cur > 0 ? ((parsed - cur) / cur) * 100 : null;
                        return (
                            <li key={it.id} className="bg-white border rounded-lg p-3">
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="font-medium text-slate-900 leading-snug">{it.material_name}</p>
                                        <p className="text-xs text-slate-500">{[it.material_code, it.category, it.unit ? `per ${it.unit}` : null].filter(Boolean).join(" • ")}</p>
                                    </div>
                                    <div className="text-right shrink-0">
                                        <p className="text-xs text-slate-500">Current rate</p>
                                        <p className="font-semibold text-slate-900">{inr(it.current_rate)}</p>
                                    </div>
                                </div>

                                {it.status === "approved" && (
                                    <Badge className="mt-2 bg-green-100 text-green-800 border-green-200 hover:bg-green-100">Your rate {inr(it.proposed_rate)} was accepted</Badge>
                                )}
                                {it.status === "rejected" && <Badge className="mt-2 bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-100">Not accepted</Badge>}
                                {it.status === "cancelled" && <Badge className="mt-2 bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-100">No longer open</Badge>}

                                {editable && (
                                    <div className="mt-2 flex items-center gap-2">
                                        <div className="relative flex-1 max-w-[220px]">
                                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">₹</span>
                                            <Input
                                                inputMode="decimal"
                                                value={draft}
                                                onChange={(e) => setDrafts((d) => ({ ...d, [it.id]: e.target.value }))}
                                                placeholder="New rate"
                                                aria-label={`New rate for ${it.material_name}`}
                                                className={`pl-7 ${bad ? "border-red-400 focus-visible:ring-red-400" : ""}`}
                                            />
                                        </div>
                                        {pct !== null && Math.abs(pct) >= 0.005 && (
                                            <span className={`inline-flex items-center gap-1 text-xs font-medium ${pct > 0 ? "text-red-600" : "text-green-600"}`}>
                                                {pct > 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                                                {pct > 0 ? "+" : ""}
                                                {pct.toFixed(1)}%
                                            </span>
                                        )}
                                        {it.status === "submitted" && !bad && parsed !== null && it.proposed_rate !== null && Math.abs(parsed - Number(it.proposed_rate)) < 0.005 && (
                                            <span className="text-xs text-amber-700 inline-flex items-center gap-1">
                                                <Clock className="h-3 w-3" /> Awaiting review
                                            </span>
                                        )}
                                    </div>
                                )}
                                {bad && <p className="text-xs text-red-600 mt-1">Enter a number greater than 0.</p>}
                            </li>
                        );
                    })}
                </ul>
            </main>

            {anyEditable && !expired && (
                <div className="fixed bottom-0 inset-x-0 bg-white border-t shadow-[0_-2px_8px_rgba(0,0,0,0.05)]">
                    <div className="max-w-3xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
                        <p className="text-sm text-slate-600">
                            {invalidCount > 0 ? `${invalidCount} invalid ${invalidCount === 1 ? "rate" : "rates"}` : `${changes.length} ${changes.length === 1 ? "rate" : "rates"} to submit`}
                        </p>
                        <Button disabled={!canSubmit} onClick={() => { setSubmitError(""); setReviewOpen(true); }}>
                            Review and submit
                        </Button>
                    </div>
                </div>
            )}

            <Dialog open={reviewOpen} onOpenChange={(o) => !submitting && setReviewOpen(o)}>
                <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Check your new rates</DialogTitle>
                        <DialogDescription>These rates will be sent for review. They do not change anything until our team approves them.</DialogDescription>
                    </DialogHeader>
                    <ul className="divide-y text-sm">
                        {changes.map((c) => (
                            <li key={c.it.id} className="py-2 flex items-center justify-between gap-3">
                                <span className="min-w-0 truncate">{c.it.material_name}</span>
                                <span className="shrink-0 text-slate-600">
                                    {inr(c.it.current_rate)} <span className="mx-1">to</span> <span className="font-semibold text-slate-900">{inr(c.rate)}</span>
                                </span>
                            </li>
                        ))}
                    </ul>
                    {submitError && <p className="text-sm text-red-600">{submitError}</p>}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setReviewOpen(false)} disabled={submitting}>Go back</Button>
                        <Button onClick={submit} disabled={submitting}>
                            {submitting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                            Submit {changes.length} {changes.length === 1 ? "rate" : "rates"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}