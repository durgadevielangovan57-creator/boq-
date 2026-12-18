import { useEffect, useMemo, useState } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, Loader2, ReceiptText, Store, Lock } from "lucide-react";
import apiFetch from "@/lib/api";

type QuoteItem = {
    id: string;
    item_name: string;
    unit: string;
    quantity: string | number;
    // The vendor is never sent our own (old) rate. vendor_rate is null until the vendor enters one.
    vendor_rate: string | number | null;
};

const num = (v: any) => Number(v) || 0;
const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// Fully public route (no login, no sidebar): {app}/quote/bom/:token
// The vendor sees only their shop's materials for this BOM (our own rate is NOT shown).
// They type their rate for each material (auto-saved), then use "Check & Submit" to
// review their rates and finalize.
export default function PublicBomQuote() {
    const { token } = useParams<{ token: string }>();
    const [quote, setQuote] = useState<any>(null);
    const [items, setItems] = useState<QuoteItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [savingId, setSavingId] = useState<string | null>(null);
    const [reviewOpen, setReviewOpen] = useState(false);
    const [submittedBy, setSubmittedBy] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [draftRates, setDraftRates] = useState<Record<string, string>>({});

    const load = () => {
        setLoading(true);
        apiFetch(`/api/fb/public/quotes/bom/${token}`)
            .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
            .then((d) => {
                setQuote(d.quote);
                setItems(d.items || []);
                setSubmittedBy(d.quote?.submitted_by || d.quote?.bom_shop_name || "");
                const dr: Record<string, string> = {};
                (d.items || []).forEach((it: QuoteItem) => { dr[it.id] = it.vendor_rate === null || it.vendor_rate === undefined ? "" : String(it.vendor_rate); });
                setDraftRates(dr);
            })
            .catch(() => setError("This quote link is invalid or has expired."))
            .finally(() => setLoading(false));
    };

    useEffect(load, [token]);

    const isSubmitted = quote?.status === "Submitted";

    const saveRate = async (item: QuoteItem, newValue: string) => {
        if (isSubmitted) return;
        const newRate = Number(newValue);
        if (!newValue.trim() || isNaN(newRate) || newRate < 0) return;
        if (item.vendor_rate !== null && item.vendor_rate !== undefined && newRate === num(item.vendor_rate)) return;
        setSavingId(item.id);
        try {
            const res = await apiFetch(`/api/fb/public/quotes/bom/${token}/save-rate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ itemId: item.id, vendorRate: newRate, changedBy: submittedBy || quote?.bom_shop_name }),
            });
            if (!res.ok) throw new Error();
            setItems((prev) => prev.map((it) => it.id === item.id ? { ...it, vendor_rate: newRate } : it));
            setQuote((q: any) => q ? { ...q, status: q.status === "Submitted" ? q.status : "Vendor Updated" } : q);
        } catch {
            setError("Failed to save that rate change. Please try again.");
        } finally {
            setSavingId(null);
        }
    };

    // Total = sum of (quantity x the rate the vendor typed) for every material.
    const draftNum = (id: string) => {
        const v = (draftRates[id] ?? "").trim();
        return v === "" || isNaN(Number(v)) || Number(v) < 0 ? null : Number(v);
    };
    const total = useMemo(
        () => items.reduce((sum, it) => sum + num(it.quantity) * (draftNum(it.id) ?? 0), 0),
        [items, draftRates] // eslint-disable-line react-hooks/exhaustive-deps
    );
    const missingRateIds = items.filter((it) => draftNum(it.id) === null).map((it) => it.id);
    const [showMissing, setShowMissing] = useState(false);

    // Save every typed rate that is not saved yet, then open the review (or point at missing rates).
    const handleCheck = async () => {
        setError("");
        for (const it of items) {
            const v = draftNum(it.id);
            if (v !== null && (it.vendor_rate === null || it.vendor_rate === undefined || v !== num(it.vendor_rate))) {
                await saveRate(it, String(v));
            }
        }
        if (missingRateIds.length > 0) {
            setShowMissing(true);
            setError("Please enter your rate for every material before submitting.");
            return;
        }
        setShowMissing(false);
        setReviewOpen(true);
    };

    const handleSubmit = async () => {
        setSubmitting(true);
        try {
            const res = await apiFetch(`/api/fb/public/quotes/bom/${token}/submit`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ submittedBy: submittedBy.trim() || quote?.bom_shop_name }),
            });
            if (!res.ok) throw new Error();
            setReviewOpen(false);
            load();
        } catch {
            setError("Failed to submit. Please check your connection and try again.");
        } finally {
            setSubmitting(false);
        }
    };

    if (loading) {
        return <div className="min-h-screen flex items-center justify-center bg-slate-50"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
    }
    if (error && !quote) {
        return <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6"><p className="text-sm text-muted-foreground">{error}</p></div>;
    }

    return (
        <div className="min-h-screen bg-slate-50 py-6 px-3 sm:px-6">
            <div className="max-w-3xl mx-auto space-y-4">
                <Card>
                    <CardHeader className="text-center border-b pb-4">
                        <div className="flex items-center justify-center gap-2 text-muted-foreground mb-1">
                            <ReceiptText className="h-5 w-5" />
                            <span className="text-xs uppercase tracking-wide">Vendor Quote</span>
                        </div>
                        <CardTitle className="text-xl flex items-center justify-center gap-2"><Store className="h-5 w-5" /> {quote?.bom_shop_name}</CardTitle>
                        <CardDescription>
                            {quote?.bom_project_name}{quote?.bom_version_label ? ` • ${quote.bom_version_label}` : ""} • {quote?.quote_number}
                        </CardDescription>
                        <div className="flex justify-center pt-2">
                            <Badge variant={isSubmitted ? "default" : "secondary"}>{quote?.status}</Badge>
                        </div>
                    </CardHeader>
                    <CardContent className="pt-4 space-y-1.5">
                        <Label>Your Shop / Company Name</Label>
                        <Input value={submittedBy} onChange={(e) => setSubmittedBy(e.target.value)} placeholder="Enter your shop name" disabled={isSubmitted} />
                        <p className="text-xs text-muted-foreground pt-1">Enter your rate for each material below, then use Check &amp; Submit.</p>
                    </CardContent>
                </Card>

                <Card>
                    <CardContent className="pt-4 overflow-x-auto">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Material</TableHead>
                                    <TableHead>Unit</TableHead>
                                    <TableHead className="text-right">Rate</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {items.map((it) => (
                                    <TableRow key={it.id}>
                                        <TableCell className="font-medium">{it.item_name}</TableCell>
                                        <TableCell>{it.unit || "-"}</TableCell>
                                        <TableCell className="text-right">
                                            {isSubmitted ? (
                                                money(num(it.vendor_rate))
                                            ) : (
                                                <Input
                                                    type="number"
                                                    inputMode="decimal"
                                                    className={`h-8 w-24 text-right ml-auto ${showMissing && draftNum(it.id) === null ? "border-red-400 bg-red-50" : ""}`}
                                                    placeholder="Enter rate"
                                                    value={draftRates[it.id] ?? ""}
                                                    onChange={(e) => setDraftRates((prev) => ({ ...prev, [it.id]: e.target.value }))}
                                                    onBlur={(e) => saveRate(it, e.target.value)}
                                                    onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                    disabled={savingId === it.id}
                                                />
                                            )}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </CardContent>
                </Card>

                {error && <p className="text-sm text-destructive text-center">{error}</p>}

                {isSubmitted ? (
                    <Card>
                        <CardContent className="py-6 text-center space-y-2">
                            <CheckCircle2 className="h-8 w-8 text-green-600 mx-auto" />
                            <p className="font-semibold">Quote Submitted</p>
                            <p className="text-sm text-muted-foreground">Thank you. This quote can no longer be edited.</p>
                        </CardContent>
                    </Card>
                ) : (
                    <Button className="w-full" size="lg" onClick={handleCheck} disabled={items.length === 0}>
                        <Lock className="h-4 w-4 mr-2" /> Check &amp; Submit
                    </Button>
                )}
            </div>

            <Dialog open={reviewOpen} onOpenChange={setReviewOpen}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle>Review Before Submitting</DialogTitle>
                        <DialogDescription>Once submitted, this quote can no longer be edited.</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2 text-sm max-h-[300px] overflow-y-auto">
                        {items.map((it) => (
                            <div key={it.id} className="flex items-center justify-between border-b py-1.5">
                                <span className="truncate pr-2">{it.item_name}</span>
                                <span className="font-semibold shrink-0">{money(draftNum(it.id) ?? 0)} / {it.unit || "unit"}</span>
                            </div>
                        ))}
                    </div>
                    <div className="grid grid-cols-1 gap-2 text-sm pt-2 border-t">
                        <div><p className="text-xs text-muted-foreground">Materials</p><p className="font-bold">{items.length}</p></div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setReviewOpen(false)} disabled={submitting}>Back</Button>
                        <Button onClick={handleSubmit} disabled={submitting}>
                            {submitting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                            Confirm &amp; Submit
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}