import React, { useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Loader2, FileSpreadsheet, Upload, Undo2, AlertTriangle, CheckCircle2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { parseBoqWorkbook, toBatchItem, ImportRow, ParsedWorkbook } from "../excelBoqImport";

// Brand-new, self-contained dialog. It only ever:
//   * POSTs to the existing /api/boq-items/batch (same as "Import Approved Proposals")
//   * DELETEs items it created itself (tagged import_source = "excel")
// Nothing else in the BOM, the product / material masters or any table is touched.

type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    projectId: string | null;
    versionId: string | null;
    boqItems: { id: string; table_data: any; created_at?: string }[];
    onChanged: () => void | Promise<void>;
};

const inr = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
const parseTd = (td: any) => {
    if (!td) return {};
    if (typeof td === "string") { try { return JSON.parse(td); } catch { return {}; } }
    return td;
};
const CHUNK = 100;

export function ExcelImportDialog({ open, onOpenChange, projectId, versionId, boqItems, onChanged }: Props) {
    const { toast } = useToast();
    const fileRef = useRef<HTMLInputElement>(null);
    const [parsed, setParsed] = useState<ParsedWorkbook | null>(null);
    const [rows, setRows] = useState<ImportRow[]>([]);
    const [sheetOn, setSheetOn] = useState<Record<string, boolean>>({});
    const [parsing, setParsing] = useState(false);
    const [saving, setSaving] = useState(false);
    const [undoing, setUndoing] = useState(false);

    // What was already imported into THIS version (for duplicate protection + undo)
    const imported = useMemo(() => {
        const keys = new Set<string>();
        const batches = new Map<string, { ids: string[]; at: string; file: string }>();
        type Batch = { ids: string[]; at: string; file: string };
        for (const it of boqItems) {
            const td = parseTd(it.table_data);
            if (td.import_source !== "excel") continue;
            if (td.import_key) keys.add(td.import_key);
            const b: Batch = batches.get(td.import_batch_id) || { ids: [] as string[], at: td.created_at || it.created_at || "", file: td.import_file || "" };
            b.ids.push(it.id);
            batches.set(td.import_batch_id, b);
        }
        const latest = Array.from(batches.entries()).sort((a, b) => (a[1].at < b[1].at ? 1 : -1))[0];
        return { keys, latest: latest ? { id: latest[0], ...latest[1] } : null };
    }, [boqItems]);

    const reset = () => { setParsed(null); setRows([]); setSheetOn({}); if (fileRef.current) fileRef.current.value = ""; };

    const handleFile = async (file?: File) => {
        if (!file) return;
        setParsing(true);
        try {
            const p = await parseBoqWorkbook(file);
            if (!p.rows.length) {
                toast({ title: "Nothing to import", description: "No item rows were found. Expected columns: Sl No, Description, Qty, Unit and Rate (or Supply / Labour).", variant: "destructive" });
                reset();
                return;
            }
            const marked = p.rows.map((r) =>
                imported.keys.has(r.importKey)
                    ? { ...r, include: false, issues: [...r.issues, "Already imported"] }
                    : r,
            );
            setParsed(p);
            setRows(marked);
            setSheetOn(Object.fromEntries(Array.from(new Set(marked.map((r) => r.sheet))).map((s) => [s, true])));
        } catch (e: any) {
            toast({ title: "Could not read file", description: e?.message || "Invalid Excel file.", variant: "destructive" });
        } finally {
            setParsing(false);
        }
    };

    const patch = (key: string, fn: (r: ImportRow) => ImportRow) => setRows((prev) => prev.map((r) => (r.key === key ? fn(r) : r)));

    const editQty = (key: string, text: string) =>
        patch(key, (r) => {
            const q = parseFloat(text);
            const qty = isFinite(q) && q >= 0 ? q : 0;
            const issues = r.issues.filter((i) => !i.startsWith("Quantity") && i !== "Zero quantity");
            if (qty === 0) issues.push("Zero quantity");
            return { ...r, qty, issues, include: issues.length === 0 };
        });

    const visible = rows.filter((r) => sheetOn[r.sheet]);
    const chosen = visible.filter((r) => r.include);
    const sheets = Array.from(new Set(rows.map((r) => r.sheet)));

    const sheetTotals = (sheet: string) => {
        const inc = rows.filter((r) => r.sheet === sheet && r.include);
        return {
            count: inc.length,
            supply: inc.reduce((a, r) => a + r.qty * r.supplyRate, 0),
            labour: inc.reduce((a, r) => a + r.qty * r.labourRate, 0),
        };
    };

    const grand = chosen.reduce((a, r) => a + r.qty * (r.supplyRate + r.labourRate), 0);

    const doImport = async () => {
        if (!projectId || !versionId || !parsed || !chosen.length) return;
        setSaving(true);
        try {
            const batchId = (globalThis.crypto as any)?.randomUUID?.() || `xl-${Date.now()}`;
            const items = chosen.map((r) => toBatchItem(r, batchId, parsed.fileName));
            for (let i = 0; i < items.length; i += CHUNK) {
                const resp = await apiFetch("/api/boq-items/batch", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ project_id: projectId, version_id: versionId, items: items.slice(i, i + CHUNK) }),
                });
                if (!resp.ok) {
                    const err = await resp.json().catch(() => ({}));
                    throw new Error(err?.message || `Import failed at rows ${i + 1}-${i + CHUNK}. Earlier rows were saved; use "Undo last import" to remove them.`);
                }
            }
            toast({ title: "Imported", description: `${items.length} lines added to this BOM version.` });
            await onChanged();
            reset();
            onOpenChange(false);
        } catch (e: any) {
            toast({ title: "Import failed", description: e?.message || "Something went wrong.", variant: "destructive" });
            await onChanged();
        } finally {
            setSaving(false);
        }
    };

    const undoLast = async () => {
        if (!imported.latest) return;
        if (!confirm(`Remove the ${imported.latest.ids.length} lines added by the last Excel import${imported.latest.file ? ` (${imported.latest.file})` : ""}? Nothing else is touched.`)) return;
        setUndoing(true);
        try {
            let failed = 0;
            for (const id of imported.latest.ids) {
                const r = await apiFetch(`/api/boq-items/${encodeURIComponent(id)}?reason=${encodeURIComponent("Excel import undone")}`, { method: "DELETE" });
                if (!r.ok) failed++;
            }
            toast(failed ? { title: "Partly undone", description: `${failed} lines could not be removed (version may be locked).`, variant: "destructive" } : { title: "Undone", description: "The last Excel import was removed." });
            await onChanged();
        } finally {
            setUndoing(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={(o) => { if (!saving && !undoing) { onOpenChange(o); if (!o) reset(); } }}>
            <DialogContent className="max-w-6xl max-h-[92vh] p-0 overflow-hidden flex flex-col">
                <DialogHeader className="p-5 pb-3 border-b border-slate-200">
                    <DialogTitle className="flex items-center gap-2"><FileSpreadsheet className="h-5 w-5 text-emerald-600" /> Import BOQ from Excel</DialogTitle>
                    <DialogDescription>
                        Each priced line becomes one BOM line (qty × supply + labour). Nothing is saved until you press Import, and
                        your products, materials and existing BOM lines are not changed.
                    </DialogDescription>
                </DialogHeader>

                <div className="flex-1 overflow-auto p-5 space-y-4">
                    <div className="flex flex-wrap items-center gap-3">
                        <input ref={fileRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
                        <Button variant="outline" onClick={() => fileRef.current?.click()} disabled={parsing || saving}>
                            {parsing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                            {parsed ? "Choose another file" : "Choose Excel file"}
                        </Button>
                        {parsed && <span className="text-sm text-slate-600">{parsed.fileName}</span>}
                        {imported.latest && (
                            <Button variant="outline" className="ml-auto text-red-600 border-red-200 hover:bg-red-50" onClick={undoLast} disabled={undoing || saving}>
                                {undoing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Undo2 className="h-4 w-4 mr-2" />}
                                Undo last Excel import ({imported.latest.ids.length} lines)
                            </Button>
                        )}
                    </div>

                    {!parsed && <p className="text-sm text-slate-500">Choose the quotation / priced BOQ workbook. Only sheets that look like item lists are read; summary, makes and cable-schedule sheets are skipped.</p>}

                    {parsed && (
                        <>
                            <div className="grid gap-2 md:grid-cols-3">
                                {sheets.map((sh) => {
                                    const t = sheetTotals(sh);
                                    const c = parsed.checks.find((x) => x.sheet === sh);
                                    const hasCheck = c && c.excelSupply !== null;
                                    const ok = hasCheck && Math.abs((c!.excelSupply ?? 0) - t.supply) < 1 && Math.abs((c!.excelLabour ?? 0) - t.labour) < 1;
                                    return (
                                        <label key={sh} className="border rounded-lg p-3 text-xs space-y-1 cursor-pointer bg-white">
                                            <div className="flex items-center gap-2 font-bold text-slate-800">
                                                <Checkbox checked={!!sheetOn[sh]} onCheckedChange={(v) => setSheetOn((p) => ({ ...p, [sh]: !!v }))} />
                                                {sh}
                                            </div>
                                            <div className="text-slate-600">{t.count} lines · Supply ₹{inr(t.supply)} · Labour ₹{inr(t.labour)}</div>
                                            {hasCheck && (
                                                <div className={ok ? "text-emerald-700 flex items-center gap-1" : "text-amber-700 flex items-center gap-1"}>
                                                    {ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
                                                    {ok ? "Matches the Excel total" : `Excel total: Supply ₹${inr(c!.excelSupply ?? 0)} · Labour ₹${inr(c!.excelLabour ?? 0)} (unticked or edited lines cause a difference)`}
                                                </div>
                                            )}
                                        </label>
                                    );
                                })}
                            </div>

                            {parsed.skippedSheets.length > 0 && (
                                <p className="text-xs text-slate-500">Skipped sheets: {parsed.skippedSheets.map((s) => s.sheet).join(", ")}</p>
                            )}

                            <div className="border rounded-lg overflow-auto max-h-[46vh]">
                                <table className="w-full text-xs">
                                    <thead className="bg-slate-50 sticky top-0 z-10">
                                        <tr className="text-left text-slate-600">
                                            <th className="p-2 w-8"></th>
                                            <th className="p-2">Sheet / row</th>
                                            <th className="p-2">Category</th>
                                            <th className="p-2">Product</th>
                                            <th className="p-2">Description</th>
                                            <th className="p-2 w-20">Qty</th>
                                            <th className="p-2">Unit</th>
                                            <th className="p-2 text-right">Supply</th>
                                            <th className="p-2 text-right">Labour</th>
                                            <th className="p-2 text-right">Amount</th>
                                            <th className="p-2">Notes</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {visible.map((r) => (
                                            <tr key={r.key} className={`border-t ${r.include ? "" : "bg-slate-50 text-slate-400"}`}>
                                                <td className="p-2"><Checkbox checked={r.include} onCheckedChange={(v) => patch(r.key, (x) => ({ ...x, include: !!v }))} /></td>
                                                <td className="p-2 whitespace-nowrap">{r.sheet} · {r.excelRow}</td>
                                                <td className="p-2 max-w-[140px] truncate" title={r.category}>{r.category}</td>
                                                <td className="p-2 max-w-[160px] truncate" title={r.product || (r.nameFromColumn ? r.title : "")}>{r.product || (r.nameFromColumn ? r.title : "")}</td>
                                                <td className="p-2 max-w-[320px] truncate" title={r.description}>{r.nameFromColumn ? r.description : r.title}</td>
                                                <td className="p-2">
                                                    <input
                                                        className="w-16 border rounded px-1 py-0.5 text-right bg-white text-slate-800"
                                                        defaultValue={r.qty}
                                                        key={`${r.key}-${r.qty}`}
                                                        onBlur={(e) => { if (e.target.value !== String(r.qty)) editQty(r.key, e.target.value); }}
                                                    />
                                                </td>
                                                <td className="p-2">{r.unit}</td>
                                                <td className="p-2 text-right">{inr(r.supplyRate)}</td>
                                                <td className="p-2 text-right">{inr(r.labourRate)}</td>
                                                <td className="p-2 text-right font-semibold">{inr(r.qty * (r.supplyRate + r.labourRate))}</td>
                                                <td className="p-2 text-amber-700">{r.issues.join(", ")}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            <p className="text-xs text-slate-500">Lines with zero quantity, no rate or a non-numeric quantity (like "RO") are listed but not ticked. Fix the quantity or tick them to include.</p>
                        </>
                    )}
                </div>

                <DialogFooter className="p-4 border-t border-slate-200 bg-slate-50">
                    <div className="flex items-center justify-between w-full gap-3">
                        <span className="text-xs font-bold text-slate-600">
                            {chosen.length} lines selected · Total ₹{inr(grand)} (excl. GST)
                        </span>
                        <div className="flex gap-2">
                            <Button variant="outline" onClick={() => { onOpenChange(false); reset(); }} disabled={saving}>Cancel</Button>
                            <Button className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold" disabled={!chosen.length || saving || !versionId} onClick={doImport}>
                                {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                                Import {chosen.length} lines
                            </Button>
                        </div>
                    </div>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

export default ExcelImportDialog;