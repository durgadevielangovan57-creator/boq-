import React, { useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Download, Upload, Loader2, AlertTriangle, FileJson } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * BOM / BOQ Import & Export — a self-contained, additive feature.
 *
 *  EXPORT  reads the version's saved lines exactly as stored (estimator + the
 *          complete table_data of every line: materials, quantities, rates,
 *          categories, calculation columns, overrides, hidden columns, etc.)
 *          and downloads them as one JSON file. Nothing is changed.
 *
 *  IMPORT  validates the file (must be a BOM export on Generate BOM, a BOQ
 *          export on Finalize BOQ), shows a preview, then ADDS the lines to
 *          the currently selected version through the existing
 *          POST /api/boq-items/batch endpoint — the same path the Excel /
 *          Approved-Proposal imports use. Existing lines are never edited,
 *          replaced or deleted. No new tables, endpoints or dependencies.
 */

export type TransferKind = "BOM" | "BOQ";

const FORMAT_ID = "buildestimate-bom-boq-transfer";
const SCHEMA_VERSION = 1;
const CHUNK = 100;

type ExportLine = { estimator: string; table_data: any };

type ExportFile = {
    format: typeof FORMAT_ID;
    schemaVersion: number;
    kind: TransferKind;
    exportedAt: string;
    source: { projectName: string; versionLabel: string; versionId: string };
    itemCount: number;
    checksum: string;
    categoryOrder?: string[];
    items: ExportLine[];
};

// FNV-1a over the serialized lines — detects a truncated / hand-edited / corrupted file.
const checksumOf = (items: ExportLine[]): string => {
    const s = JSON.stringify(items);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
};

const parseTd = (td: any): any => {
    if (!td) return {};
    if (typeof td === "string") { try { return JSON.parse(td) || {}; } catch { return {}; } }
    return td;
};

const safeName = (s: string) => (s || "").replace(/[\\/:*?"<>|#&'()%,;=+@!^~`$\[\]{}]+/g, "").trim().replace(/\s+/g, "_") || "Project";

const lineName = (td: any) => td.product_name || td.category_name || td.title || td.name || "Item";
const lineCategory = (td: any) => String(td.category_name || td.category || "General").trim();
const lineQty = (td: any) => td.finalize_qty ?? td.qty ?? td.quantity ?? "";
const lineRate = (td: any) => td.finalize_rate ?? td.rate ?? "";

const hasUnresolvedAmendment = (td: any) =>
    [...(Array.isArray(td.materialLines) ? td.materialLines : []), ...(Array.isArray(td.step11_items) ? td.step11_items : [])]
        .some((l: any) => l?.rate_amendment_status === "pending" || l?.rate_amendment_status === "draft");

type Parsed = { file: ExportFile; fileName: string };

type Props = {
    kind: TransferKind;
    projectId: string | null;
    projectName?: string;
    versionId: string | null;
    versionLabel?: string;
    /** true when the target version is locked / submitted / read-only */
    importDisabled?: boolean;
    importDisabledReason?: string;
    /** true when the page has edits not yet saved to the server (they won't be in the export) */
    hasUnsavedChanges?: boolean;
    /** BOQ only: the current category order, saved in the export so the layout can be reproduced */
    categoryOrder?: string[];
    /** called after lines were added, so the page can reload its list with its own loader */
    onImported: () => void | Promise<void>;
    /** BOQ only: called when the saved category order of the (empty) target version was set from the file */
    onCategoryOrderApplied?: (versionId: string, order: string[]) => void;
    /** called after a brand-new empty version was created for the import; the page should list + select it */
    onVersionCreated?: (version: any) => void | Promise<void>;
    className?: string;
};

export function BomBoqTransferButtons({
    kind, projectId, projectName, versionId, versionLabel,
    importDisabled, importDisabledReason, hasUnsavedChanges, categoryOrder,
    onImported, onCategoryOrderApplied, onVersionCreated, className,
}: Props) {
    const { toast } = useToast();
    const fileRef = useRef<HTMLInputElement>(null);
    const [exporting, setExporting] = useState(false);
    const [open, setOpen] = useState(false);
    const [parsed, setParsed] = useState<Parsed | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    // "here" = add to the selected version; "new" = create a fresh empty version and import only the file's lines into it
    const [target, setTarget] = useState<"here" | "new">("new");

    const where = kind === "BOM" ? "Generate BOM" : "Finalize BOQ";
    const otherWhere = kind === "BOM" ? "Finalize BOQ" : "Generate BOM";
    const otherKind: TransferKind = kind === "BOM" ? "BOQ" : "BOM";

    const fetchVersionItems = async (vid: string): Promise<any[]> => {
        const res = await apiFetch(`/api/boq-items/version/${encodeURIComponent(vid)}`, { headers: {} });
        if (!res.ok) throw new Error(`Could not read the ${kind} (${res.status})`);
        const data = await res.json();
        return data.items || [];
    };

    // ── Export ────────────────────────────────────────────────────────────
    const doExport = async () => {
        if (!versionId) return;
        if (hasUnsavedChanges && !confirm("You have edits that are not saved yet. They will NOT be in the export. Export the last saved state anyway?")) return;
        setExporting(true);
        try {
            const rows = await fetchVersionItems(versionId);
            if (!rows.length) {
                toast({ title: `Nothing to export`, description: `This ${kind} has no lines yet.` });
                return;
            }
            const items: ExportLine[] = rows.map((r: any) => ({
                estimator: r.estimator || "General",
                table_data: JSON.parse(JSON.stringify(parseTd(r.table_data))),
            }));
            const file: ExportFile = {
                format: FORMAT_ID,
                schemaVersion: SCHEMA_VERSION,
                kind,
                exportedAt: new Date().toISOString(),
                source: { projectName: projectName || "", versionLabel: versionLabel || "", versionId },
                itemCount: items.length,
                checksum: checksumOf(items),
                ...(kind === "BOQ" && categoryOrder?.length ? { categoryOrder } : {}),
                items,
            };
            const blob = new Blob([JSON.stringify(file, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${safeName(projectName || "Project")}_${versionLabel ? safeName(versionLabel) + "_" : ""}${kind}_export.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            toast({ title: "Exported", description: `${items.length} ${kind} lines downloaded.` });
        } catch (e: any) {
            toast({ title: "Export failed", description: e?.message || "Something went wrong.", variant: "destructive" });
        } finally {
            setExporting(false);
        }
    };

    // ── Import: read + validate ───────────────────────────────────────────
    const reset = () => { setParsed(null); setError(null); setTarget("new"); if (fileRef.current) fileRef.current.value = ""; };

    const handleFile = async (f?: File) => {
        if (!f) return;
        setParsed(null);
        setError(null);
        let obj: any;
        try {
            obj = JSON.parse(await f.text());
        } catch {
            setError("This is not a BOM/BOQ export file. Please choose a .json file that was exported from this app.");
            return;
        }
        if (!obj || obj.format !== FORMAT_ID || !Array.isArray(obj.items)) {
            setError("This is not a BOM/BOQ export file. Please choose a .json file that was exported from this app.");
            return;
        }
        if (obj.kind !== "BOM" && obj.kind !== "BOQ") {
            setError("The file does not say whether it is a BOM or a BOQ, so it cannot be imported.");
            return;
        }
        if (obj.kind !== kind) {
            setError(`This file is a ${obj.kind} export. ${obj.kind} files can only be imported in ${otherWhere}; ${where} accepts ${kind} files only.`);
            return;
        }
        if (typeof obj.schemaVersion !== "number" || obj.schemaVersion > SCHEMA_VERSION) {
            setError("This file was made by a newer version of the app and cannot be read here.");
            return;
        }
        const bad = obj.items.findIndex((it: any) => !it || typeof it.table_data !== "object" || it.table_data === null || Array.isArray(it.table_data));
        if (bad !== -1) {
            setError(`Line ${bad + 1} in the file is malformed, so nothing was imported.`);
            return;
        }
        if (!obj.items.length) {
            setError("The file has no lines to import.");
            return;
        }
        if (obj.checksum !== checksumOf(obj.items) || obj.itemCount !== obj.items.length) {
            setError("The file appears to be modified or incomplete (integrity check failed). Please export it again from the source.");
            return;
        }
        setParsed({ file: obj as ExportFile, fileName: f.name });
    };

    // ── Import: add through the existing batch endpoint ───────────────────
    const doImport = async () => {
        if (!parsed || !projectId || !versionId) return;
        setSaving(true);
        try {
            let targetVersionId = versionId;
            let createdVersion: any = null;
            if (target === "new" && onVersionCreated) {
                const vr = await apiFetch("/api/boq-versions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ project_id: projectId, type: kind === "BOM" ? "bom" : "boq" }),
                });
                if (!vr.ok) throw new Error("Could not create a new version for the import. Nothing was imported.");
                createdVersion = await vr.json();
                if (!createdVersion?.id) throw new Error("Could not create a new version for the import. Nothing was imported.");
                targetVersionId = createdVersion.id;
            }
            const before = createdVersion ? [] : await fetchVersionItems(targetVersionId);
            const items = parsed.file.items.map((it) => ({ estimator: it.estimator || "General", table_data: it.table_data }));
            for (let i = 0; i < items.length; i += CHUNK) {
                const resp = await apiFetch("/api/boq-items/batch", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ project_id: projectId, version_id: targetVersionId, items: items.slice(i, i + CHUNK) }),
                });
                if (!resp.ok) {
                    const err = await resp.json().catch(() => ({}));
                    throw new Error(err?.message || `Import stopped at lines ${i + 1}-${i + CHUNK}. Lines before that were already added.`);
                }
            }
            const after = await fetchVersionItems(targetVersionId);
            const added = Math.max(0, after.length - before.length);
            const skipped = items.length - added;

            // BOQ into an empty version: reproduce the exported category order (never touches a non-empty BOQ).
            const order = parsed.file.categoryOrder;
            if (kind === "BOQ" && before.length === 0 && Array.isArray(order) && order.length) {
                try {
                    const r = await apiFetch(`/api/boq-versions/${encodeURIComponent(targetVersionId)}/category-order`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ categoryOrder: order }),
                    });
                    if (r.ok) onCategoryOrderApplied?.(targetVersionId, order);
                } catch { /* order is cosmetic; lines are already in */ }
            }

            toast({
                title: "Imported",
                description: `${added} ${kind} line${added === 1 ? "" : "s"} added.${skipped > 0 ? ` ${skipped} identical line${skipped === 1 ? " was" : "s were"} already here and skipped.` : ""}`,
            });
            if (createdVersion) await onVersionCreated?.(createdVersion);
            else await onImported();
            reset();
            setOpen(false);
        } catch (e: any) {
            toast({ title: "Import failed", description: e?.message || "Something went wrong.", variant: "destructive" });
            await onImported();
        } finally {
            setSaving(false);
        }
    };

    const iconBtn = "flex items-center justify-center h-8 w-8 rounded-full border bg-white shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

    const summary = parsed
        ? (() => {
            const tds = parsed.file.items.map((i) => parseTd(i.table_data));
            const cats = Array.from(new Set(tds.map(lineCategory)));
            const amend = tds.filter(hasUnresolvedAmendment).length;
            return { tds, cats, amend };
        })()
        : null;

    return (
        <>
            <div className={cn("flex items-center gap-1.5", className)}>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button
                            type="button"
                            aria-label={`Import ${kind}`}
                            disabled={!versionId || !projectId || !!importDisabled}
                            onClick={() => { reset(); setOpen(true); }}
                            className={cn(iconBtn, "border-emerald-200 text-emerald-700 hover:bg-emerald-50")}
                        >
                            <Upload className="h-3.5 w-3.5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                        {!versionId ? `Select a project and version to import a ${kind}` : importDisabled ? (importDisabledReason || "This version is locked") : `Import a ${kind} file`}
                    </TooltipContent>
                </Tooltip>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button
                            type="button"
                            aria-label={`Export ${kind}`}
                            disabled={!versionId || exporting}
                            onClick={doExport}
                            className={cn(iconBtn, "border-indigo-200 text-indigo-700 hover:bg-indigo-50")}
                        >
                            {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{versionId ? `Export this ${kind} to a file` : `Select a project and version to export`}</TooltipContent>
                </Tooltip>
            </div>

            <Dialog open={open} onOpenChange={(o) => { if (!saving) { setOpen(o); if (!o) reset(); } }}>
                <DialogContent className="max-w-3xl max-h-[88vh] p-0 overflow-hidden flex flex-col">
                    <DialogHeader className="p-5 pb-3 border-b border-slate-200">
                        <DialogTitle className="flex items-center gap-2"><FileJson className="h-5 w-5 text-emerald-600" /> Import {kind}</DialogTitle>
                        <DialogDescription>
                            Lines from the file are added to {projectName ? <b>{projectName}</b> : "this project"}.
                            Existing lines are never changed or replaced, and nothing is saved until you press Import.
                        </DialogDescription>
                    </DialogHeader>

                    <div className="flex-1 overflow-auto p-5 space-y-4">
                        <div className="flex flex-wrap items-center gap-3">
                            <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => handleFile(e.target.files?.[0])} />
                            <Button variant="outline" onClick={() => fileRef.current?.click()} disabled={saving}>
                                <Upload className="h-4 w-4 mr-2" /> {parsed ? "Choose another file" : `Choose ${kind} file`}
                            </Button>
                            {parsed && <span className="text-sm text-slate-600">{parsed.fileName}</span>}
                        </div>

                        {error && (
                            <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" /> <span>{error}</span>
                            </div>
                        )}

                        {!parsed && !error && (
                            <p className="text-sm text-slate-500">
                                Choose a {kind} file that was exported from {where}. {otherKind} files are not accepted here.
                            </p>
                        )}

                        {parsed && summary && (
                            <>
                                {onVersionCreated && (
                                    <div className="rounded-lg border p-3 text-sm space-y-2">
                                        <div className="text-xs font-bold text-slate-700">Where should these lines go?</div>
                                        <label className="flex items-start gap-2 cursor-pointer">
                                            <input type="radio" className="mt-1" checked={target === "new"} onChange={() => setTarget("new")} />
                                            <span><b>A new empty version</b> (recommended) — shows exactly what was exported, and the current version stays as it is.</span>
                                        </label>
                                        <label className="flex items-start gap-2 cursor-pointer">
                                            <input type="radio" className="mt-1" checked={target === "here"} onChange={() => setTarget("here")} />
                                            <span><b>Add to the selected version{versionLabel ? ` (${versionLabel})` : ""}</b> — lines are added after the ones already there, so totals include both.</span>
                                        </label>
                                    </div>
                                )}

                                <div className="grid gap-2 sm:grid-cols-3 text-xs">
                                    <div className="rounded-lg border p-3"><div className="text-slate-500">Exported from</div><div className="font-bold text-slate-800">{parsed.file.source.projectName || "—"} {parsed.file.source.versionLabel}</div></div>
                                    <div className="rounded-lg border p-3"><div className="text-slate-500">Exported on</div><div className="font-bold text-slate-800">{new Date(parsed.file.exportedAt).toLocaleString()}</div></div>
                                    <div className="rounded-lg border p-3"><div className="text-slate-500">Lines · Categories</div><div className="font-bold text-slate-800">{parsed.file.items.length} · {summary.cats.length}</div></div>
                                </div>

                                {summary.amend > 0 && (
                                    <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                                        <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                                        <span>{summary.amend} line{summary.amend === 1 ? " has" : "s have"} a rate change that was still pending in the source. It is imported exactly as it was; its approval request does not come along.</span>
                                    </div>
                                )}

                                <div className="border rounded-lg overflow-auto max-h-[40vh]">
                                    <table className="w-full text-xs">
                                        <thead className="bg-slate-50 sticky top-0 z-10">
                                            <tr className="text-left text-slate-600">
                                                <th className="p-2 w-10">#</th>
                                                <th className="p-2">Item</th>
                                                <th className="p-2">Category</th>
                                                <th className="p-2 text-right">Qty</th>
                                                <th className="p-2">Unit</th>
                                                <th className="p-2 text-right">Rate</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {summary.tds.map((td, i) => (
                                                <tr key={i} className="border-t">
                                                    <td className="p-2 text-slate-400">{i + 1}</td>
                                                    <td className="p-2 max-w-[280px] truncate" title={String(lineName(td))}>{String(lineName(td))}</td>
                                                    <td className="p-2 max-w-[160px] truncate">{lineCategory(td)}</td>
                                                    <td className="p-2 text-right">{String(lineQty(td))}</td>
                                                    <td className="p-2">{td.unit || ""}</td>
                                                    <td className="p-2 text-right">{lineRate(td) !== "" ? Number(lineRate(td)).toLocaleString("en-IN", { maximumFractionDigits: 2 }) : ""}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </>
                        )}
                    </div>

                    <DialogFooter className="p-4 border-t border-slate-200 bg-slate-50">
                        <div className="flex items-center justify-between w-full gap-3">
                            <span className="text-xs font-bold text-slate-600">{parsed ? `${parsed.file.items.length} lines ready to add` : ""}</span>
                            <div className="flex gap-2">
                                <Button variant="outline" onClick={() => { setOpen(false); reset(); }} disabled={saving}>Cancel</Button>
                                <Button className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold" disabled={!parsed || saving} onClick={doImport}>
                                    {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                                    Import {parsed ? parsed.file.items.length : ""} lines
                                </Button>
                            </div>
                        </div>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}