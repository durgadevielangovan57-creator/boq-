import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, Store, X, CheckCircle2, AlertTriangle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useData } from "@/lib/store";

/**
 * Shared "map materials to a shop and submit for approval" dialog.
 *
 *  - source "bom_excel":      rows come from Excel-imported BOM lines. Name / unit / rate come
 *                             from the Excel line; category, subcategory, HSN and SAC are
 *                             pre-filled from existing materials where a match exists.
 *  - source "materials_page": rows are existing materials. Their details are reused as they are.
 *
 * It only calls POST /api/material-mapping/submit, which creates normal pending rows in
 * material_submissions (they appear on the existing Material Submission Approval page).
 * Nothing is saved to the Materials list until an admin approves.
 */

export type MappingRow = {
    key: string;
    name: string;
    unit: string;
    rate: number | string;
    category?: string;
    subcategory?: string;
    hsn_code?: string;
    sac_code?: string;
    material_id?: string;   // existing material (materials_page)
    boq_item_id?: string;   // source BOM line (bom_excel)
};

type EditRow = {
    key: string;
    name: string;
    unit: string;
    rate: string;
    category: string;
    subcategory: string;
    hsn_code: string;
    sac_code: string;
    material_id?: string;
    boq_item_id?: string;
    template_id?: string | null;
    matched?: boolean;
};

type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    source: "bom_excel" | "materials_page";
    rows: MappingRow[];
    shops?: { id: string | number; name: string; disabled?: boolean }[];
    boqVersionId?: string | null;
    onSubmitted?: () => void;
};

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const selectCls = "h-8 w-full rounded-md border border-input bg-background px-2 text-xs";

const authHeaders = (): Record<string, string> => {
    const token = localStorage.getItem("authToken");
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (token) h["Authorization"] = `Bearer ${token}`;
    return h;
};

export function MaterialShopMappingDialog({ open, onOpenChange, source, rows: inRows, shops, boqVersionId, onSubmitted }: Props) {
    const { toast } = useToast();
    const store = useData();
    const shopList = useMemo(
        () => (shops || (store.shops as any[]) || []).filter((s: any) => !s.disabled).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name))),
        [shops, store.shops],
    );

    const [rows, setRows] = useState<EditRow[]>([]);
    const [shopId, setShopId] = useState("");
    const [categories, setCategories] = useState<string[]>([]);
    const [subs, setSubs] = useState<Record<string, string[]>>({});
    const [loadingInfo, setLoadingInfo] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [result, setResult] = useState<{ created: number; skipped: { name: string; reason: string }[] } | null>(null);
    const requestedSubs = useRef<Set<string>>(new Set());

    const loadSubs = async (cat: string) => {
        const k = cat.trim();
        if (!k || requestedSubs.current.has(k)) return;
        requestedSubs.current.add(k);
        try {
            const r = await fetch(`/api/material-subcategories/${encodeURIComponent(k)}`, { headers: authHeaders() });
            if (r.ok) {
                const list = (await r.json()).subcategories || [];
                setSubs((p) => ({ ...p, [k]: list.map((x: any) => (typeof x === "string" ? x : x?.name)).filter(Boolean) }));
            }
        } catch { /* dropdown just stays empty */ }
    };

    // (Re)initialise every time the dialog opens
    useEffect(() => {
        if (!open) return;
        setShopId("");
        setResult(null);
        setSubmitting(false);
        const initial: EditRow[] = inRows.map((r) => ({
            key: r.key,
            name: r.name || "",
            unit: r.unit || "",
            rate: String(r.rate ?? ""),
            category: r.category || "",
            subcategory: r.subcategory || "",
            hsn_code: r.hsn_code || "",
            sac_code: r.sac_code || "",
            material_id: r.material_id,
            boq_item_id: r.boq_item_id,
            template_id: null,
            matched: false,
        }));
        setRows(initial);

        let cancelled = false;
        (async () => {
            setLoadingInfo(true);
            try {
                const c = await fetch("/api/material-categories", { headers: authHeaders() });
                if (c.ok && !cancelled) setCategories(((await c.json()).categories || []).map((x: any) => (typeof x === "string" ? x : x?.name)).filter(Boolean));
            } catch { /* ignore */ }

            // Pre-fill from existing material information (Excel rows only)
            if (source === "bom_excel" && initial.length) {
                try {
                    const resp = await fetch("/api/material-mapping/lookup", {
                        method: "POST",
                        headers: authHeaders(),
                        body: JSON.stringify({ names: initial.map((r) => r.name) }),
                    });
                    if (resp.ok && !cancelled) {
                        const { matches } = await resp.json();
                        setRows((prev) =>
                            prev.map((r) => {
                                const m = matches?.[norm(r.name)];
                                if (!m) return r;
                                return {
                                    ...r,
                                    category: r.category || m.category || "",
                                    subcategory: r.subcategory || m.subcategory || "",
                                    unit: r.unit || m.unit || "",
                                    hsn_code: r.hsn_code || m.hsn_code || "",
                                    sac_code: r.sac_code || m.sac_code || "",
                                    template_id: m.template_id || null,
                                    matched: true,
                                };
                            }),
                        );
                    }
                } catch { /* user can still fill the fields by hand */ }
            }
            if (!cancelled) setLoadingInfo(false);
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    // load subcategory lists for the categories in use
    useEffect(() => {
        if (!open) return;
        Array.from(new Set(rows.map((r) => r.category).filter(Boolean))).forEach((c) => loadSubs(c));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, rows.map((r) => r.category).join("|")]);

    const patch = (key: string, p: Partial<EditRow>) => setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...p } : r)));
    const remove = (key: string) => setRows((prev) => prev.filter((r) => r.key !== key));

    const problems = useMemo(() => {
        const out: string[] = [];
        rows.forEach((r) => {
            if (!r.name.trim()) out.push("A material has no name");
            const n = Number(r.rate);
            if (r.rate === "" || !Number.isFinite(n) || n < 0) out.push(`"${r.name || "Unnamed"}": enter a valid rate`);
        });
        return out;
    }, [rows]);

    const submit = async () => {
        if (!shopId) { toast({ title: "Select a shop", description: "Choose the shop these materials should be mapped to.", variant: "destructive" }); return; }
        if (rows.length === 0) return;
        if (problems.length) { toast({ title: "Please fix the highlighted details", description: problems[0], variant: "destructive" }); return; }
        setSubmitting(true);
        try {
            const resp = await fetch("/api/material-mapping/submit", {
                method: "POST",
                headers: authHeaders(),
                body: JSON.stringify({
                    source,
                    shop_id: shopId,
                    boq_version_id: boqVersionId || null,
                    items: rows.map((r) => ({
                        name: r.name,
                        unit: r.unit,
                        rate: Number(r.rate),
                        category: r.category,
                        subcategory: r.subcategory,
                        hsn_code: r.hsn_code,
                        sac_code: r.sac_code,
                        material_id: r.material_id,
                        boq_item_id: r.boq_item_id,
                        template_id: r.template_id,
                    })),
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(data?.message || "Submission failed");
            setResult({ created: data.created || 0, skipped: data.skipped || [] });
            if ((data.created || 0) > 0) {
                toast({ title: "Submitted for approval", description: data.message });
                onSubmitted?.();
            }
        } catch (e: any) {
            toast({ title: "Could not submit", description: e?.message || "Please try again.", variant: "destructive" });
        } finally {
            setSubmitting(false);
        }
    };

    const catOptions = (cur: string) => (cur && !categories.includes(cur) ? [cur, ...categories] : categories);
    const subOptions = (cat: string, cur: string) => {
        const list = subs[cat] || [];
        return cur && !list.includes(cur) ? [cur, ...list] : list;
    };

    return (
        <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
            <DialogContent className="max-w-6xl max-h-[90vh] flex flex-col">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2"><Store className="h-5 w-5" /> Map {rows.length} material{rows.length === 1 ? "" : "s"} to a shop</DialogTitle>
                    <DialogDescription>
                        Review the details, choose a shop and submit. Materials are added to the Materials list only after an admin approves them.
                    </DialogDescription>
                </DialogHeader>

                {result ? (
                    <div className="space-y-3 py-2 overflow-y-auto">
                        <div className="flex items-center gap-2 text-sm font-semibold text-emerald-700">
                            <CheckCircle2 className="h-5 w-5" /> {result.created} material{result.created === 1 ? "" : "s"} submitted for approval.
                        </div>
                        {result.skipped.length > 0 && (
                            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
                                <div className="flex items-center gap-2 font-semibold text-amber-800 mb-2"><AlertTriangle className="h-4 w-4" /> {result.skipped.length} skipped</div>
                                <ul className="space-y-1 max-h-48 overflow-y-auto text-xs text-amber-900">
                                    {result.skipped.map((s, i) => (<li key={i}><b>{s.name}</b> — {s.reason}</li>))}
                                </ul>
                            </div>
                        )}
                        <DialogFooter><Button onClick={() => onOpenChange(false)}>Close</Button></DialogFooter>
                    </div>
                ) : (
                    <>
                        <div className="flex flex-wrap items-end gap-3">
                            <div className="w-full sm:w-80">
                                <label className="text-xs font-semibold uppercase text-slate-500">Shop <span className="text-red-500">*</span></label>
                                <select className={`${selectCls} h-9 text-sm`} value={shopId} onChange={(e) => setShopId(e.target.value)}>
                                    <option value="">Select shop…</option>
                                    {shopList.map((s: any) => (<option key={s.id} value={String(s.id)}>{s.name}</option>))}
                                </select>
                            </div>
                            {loadingInfo && <span className="text-xs text-slate-500 flex items-center gap-1 pb-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading existing material details…</span>}
                        </div>

                        <div className="flex-1 overflow-auto border rounded-md">
                            <table className="w-full text-xs min-w-[900px]">
                                <thead className="bg-slate-100 sticky top-0 z-10">
                                    <tr className="text-left text-[10px] uppercase text-slate-500">
                                        <th className="p-2 w-[24%]">Material name</th>
                                        <th className="p-2 w-[15%]">Category</th>
                                        <th className="p-2 w-[15%]">Subcategory</th>
                                        <th className="p-2 w-[8%]">Unit</th>
                                        <th className="p-2 w-[10%]">Rate (₹)</th>
                                        <th className="p-2 w-[11%]">HSN</th>
                                        <th className="p-2 w-[11%]">SAC</th>
                                        <th className="p-2 w-[6%]" />
                                    </tr>
                                </thead>
                                <tbody className="divide-y">
                                    {rows.map((r) => {
                                        const badRate = r.rate === "" || !Number.isFinite(Number(r.rate)) || Number(r.rate) < 0;
                                        return (
                                            <tr key={r.key} className="align-top">
                                                <td className="p-1.5">
                                                    <Input
                                                        value={r.name}
                                                        onChange={(e) => patch(r.key, { name: e.target.value })}
                                                        readOnly={source === "materials_page"}
                                                        className={`h-8 text-xs ${source === "materials_page" ? "bg-slate-50" : ""}`}
                                                    />
                                                    {r.matched && <Badge variant="outline" className="mt-1 text-[9px] px-1 py-0 border-emerald-300 bg-emerald-50 text-emerald-700">Existing material</Badge>}
                                                </td>
                                                <td className="p-1.5">
                                                    <select className={selectCls} value={r.category} onChange={(e) => patch(r.key, { category: e.target.value, subcategory: "" })}>
                                                        <option value="">—</option>
                                                        {catOptions(r.category).map((c) => (<option key={c} value={c}>{c}</option>))}
                                                    </select>
                                                </td>
                                                <td className="p-1.5">
                                                    <select className={selectCls} value={r.subcategory} onChange={(e) => patch(r.key, { subcategory: e.target.value })} disabled={!r.category}>
                                                        <option value="">—</option>
                                                        {subOptions(r.category, r.subcategory).map((c) => (<option key={c} value={c}>{c}</option>))}
                                                    </select>
                                                </td>
                                                <td className="p-1.5"><Input value={r.unit} onChange={(e) => patch(r.key, { unit: e.target.value })} className="h-8 text-xs" /></td>
                                                <td className="p-1.5"><Input value={r.rate} inputMode="decimal" onChange={(e) => patch(r.key, { rate: e.target.value })} className={`h-8 text-xs ${badRate ? "border-red-400" : ""}`} /></td>
                                                <td className="p-1.5"><Input value={r.hsn_code} onChange={(e) => patch(r.key, { hsn_code: e.target.value })} className="h-8 text-xs" /></td>
                                                <td className="p-1.5"><Input value={r.sac_code} onChange={(e) => patch(r.key, { sac_code: e.target.value })} className="h-8 text-xs" /></td>
                                                <td className="p-1.5 text-center">
                                                    <button type="button" onClick={() => remove(r.key)} className="text-slate-400 hover:text-red-600" title="Remove from this submission"><X className="h-4 w-4" /></button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                    {rows.length === 0 && (<tr><td colSpan={8} className="p-6 text-center text-slate-500">No materials selected.</td></tr>)}
                                </tbody>
                            </table>
                        </div>

                        <DialogFooter className="gap-2">
                            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>Cancel</Button>
                            <Button onClick={submit} disabled={submitting || rows.length === 0 || !shopId}>
                                {submitting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                                Submit for Approval ({rows.length})
                            </Button>
                        </DialogFooter>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}