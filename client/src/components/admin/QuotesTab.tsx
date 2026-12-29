import { useState, useEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import * as XLSX from "xlsx";
import ExcelJS from "exceljs";
import html2pdf from "html2pdf.js";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
    Plus, Trash2, Send, BarChart3, ArrowLeft, Search as SearchIcon, Upload, FileSpreadsheet,
    Download, Link as LinkIcon, Copy, Loader2, FolderKanban, Users, Package, Save, Check, ChevronsUpDown, X, Pencil, Eye, Maximize2, Minimize2, ShieldCheck
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { downloadQuoteItemTemplate } from "@/lib/quoteItemTemplate";
import apiFetch from "@/lib/api";
import { MaterialPickerDialog, PickedMaterial } from "./MaterialPickerDialog";
import { QuoteMaterialSubmitDialog } from "./QuoteMaterialSubmitDialog";

function emptyItem() {
    return { itemName: "", description: "", uom: "", quantity: 1, spec: "" };
}

// ------------------------------------------------------------------
// Standard Quote Creation (manual items, material picker, Excel import)
// ------------------------------------------------------------------
function CreateQuoteDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void }) {
    const { toast } = useToast();
    const [title, setTitle] = useState("");
    const [description, setDescription] = useState("");
    const [validUntil, setValidUntil] = useState("");
    const [items, setItems] = useState<any[]>([emptyItem()]);
    const [saving, setSaving] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerForRow, setPickerForRow] = useState<number | null>(null);
    const [expanded, setExpanded] = useState(false); // full-screen toggle for the dialog

    // Excel/CSV Import — column mapping dialog state (mirrors the "Import and Map"
    // flow used in Create Sketch Plan, so any column layout can be mapped instead of
    // requiring exact header names like "Item Name"/"UOM"/"Quantity").
    const [importDialogOpen, setImportDialogOpen] = useState(false);
    const [importFileName, setImportFileName] = useState<string | null>(null);
    const [importHeaders, setImportHeaders] = useState<string[]>([]);
    const [importRows, setImportRows] = useState<any[][]>([]);
    const [importMappings, setImportMappings] = useState<Record<string, number>>({
        itemName: -1, description: -1, spec: -1, uom: -1, quantity: -1,
    });
    const [isParsingImport, setIsParsingImport] = useState(false);

    useEffect(() => {
        if (open) {
            setExpanded(false);
            setTitle("");
            setDescription("");
            setValidUntil("");
            setItems([emptyItem()]);
            setImportDialogOpen(false);
            setImportFileName(null);
            setImportHeaders([]);
            setImportRows([]);
        }
    }, [open]);

    const setItem = (idx: number, patch: any) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    const addItem = () => setItems((prev) => [...prev, emptyItem()]);
    const removeItem = (idx: number) => setItems((prev) => prev.filter((_, i) => i !== idx));

    const openPickerForRow = (idx: number) => {
        setPickerForRow(idx);
        setPickerOpen(true);
    };

    const onMaterialPicked = (m: PickedMaterial) => {
        if (pickerForRow === null) return;
        setItem(pickerForRow, { itemName: m.name, uom: m.unit || "", spec: m.description || "" });
    };

    const performQuoteSmartMapping = (headers: string[]): Record<string, number> => {
        const mappings: Record<string, number> = { itemName: -1, description: -1, spec: -1, uom: -1, quantity: -1 };
        headers.forEach((header, idx) => {
            const h = header.toLowerCase().trim();
            if (h.includes("spec")) {
                if (mappings.spec === -1) mappings.spec = idx;
            } else if (h.includes("desc")) {
                if (mappings.description === -1) mappings.description = idx;
            } else if (h.includes("item") || h.includes("material") || h.includes("name") || h.includes("product") || h.includes("particular")) {
                if (mappings.itemName === -1) mappings.itemName = idx;
            } else if (h === "uom" || h === "unit" || h.includes("unit")) {
                if (mappings.uom === -1) mappings.uom = idx;
            } else if (h.includes("qty") || h.includes("quant")) {
                if (mappings.quantity === -1) mappings.quantity = idx;
            }
        });
        return mappings;
    };

    const handleImportFileSelect = (file: File) => {
        setImportFileName(file.name);
        setIsParsingImport(true);
        const reader = new FileReader();
        reader.onload = (evt) => {
            try {
                const data = evt.target?.result;
                const wb = XLSX.read(data, { type: "binary" });
                const sheet = wb.Sheets[wb.SheetNames[0]];
                const jsonData: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });

                if (jsonData.length === 0) {
                    toast({ title: "Import Error", description: "The file appears to be empty.", variant: "destructive" });
                    setImportFileName(null);
                    return;
                }

                let headerRowIdx = 0;
                while (headerRowIdx < jsonData.length && (!jsonData[headerRowIdx] || jsonData[headerRowIdx].length === 0)) headerRowIdx++;
                if (headerRowIdx >= jsonData.length) {
                    toast({ title: "Import Error", description: "No data rows found in the file.", variant: "destructive" });
                    setImportFileName(null);
                    return;
                }

                const headers = jsonData[headerRowIdx].map((h: any) => String(h ?? "").trim());
                const rows = jsonData.slice(headerRowIdx + 1).filter((r: any) => r && r.length > 0 && r.some((c: any) => c !== null && c !== undefined && c !== ""));

                setImportHeaders(headers);
                setImportRows(rows);
                setImportMappings(performQuoteSmartMapping(headers));
            } catch {
                toast({ title: "Error Parsing File", description: "Failed to read the file. Use .xlsx, .xls, or .csv.", variant: "destructive" });
                setImportFileName(null);
            } finally {
                setIsParsingImport(false);
            }
        };
        reader.readAsBinaryString(file);
    };

    const applyImportMapping = () => {
        if (importRows.length === 0) return;
        const getMapped = (row: any[], field: string) => {
            const colIdx = importMappings[field];
            if (colIdx === undefined || colIdx === -1) return "";
            return String(row[colIdx] ?? "").trim();
        };
        const imported = importRows.map((row) => ({
            itemName: getMapped(row, "itemName"),
            description: getMapped(row, "description"),
            spec: getMapped(row, "spec"),
            uom: getMapped(row, "uom"),
            quantity: Number(getMapped(row, "quantity")) || 1,
        })).filter((it) => it.itemName);

        if (imported.length === 0) {
            toast({ title: "Nothing imported", description: "No rows had a value in the mapped Item Name column.", variant: "destructive" });
            return;
        }
        setItems((prev) => {
            const cleaned = prev.filter((p) => p.itemName.trim());
            return [...cleaned, ...imported];
        });
        toast({ title: "Imported", description: `${imported.length} item(s) added from file.` });

        setImportDialogOpen(false);
        setImportFileName(null);
        setImportHeaders([]);
        setImportRows([]);
    };

    const create = async () => {
        if (!title.trim() || items.some((i) => !i.itemName.trim())) {
            toast({ title: "Missing info", description: "Title and every item name are required.", variant: "destructive" });
            return;
        }
        setSaving(true);
        try {
            const res = await apiFetch("/api/fb/quotes", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title, description, validUntil: validUntil || null, items }),
            });
            if (!res.ok) {
                const bodyPreview = await res.text().catch(() => "");
                throw new Error(`HTTP ${res.status}: ${bodyPreview.slice(0, 200)}`);
            }
            toast({ title: "Quote created" });
            onOpenChange(false);
            onCreated();
        } catch (err: any) {
            console.error("[CreateQuoteDialog] create failed:", err);
            toast({ title: "Error", description: err?.message ? `Failed to create quote: ${err.message}` : "Failed to create quote", variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <Dialog open={open} onOpenChange={onOpenChange}>
                <DialogContent className={expanded
                    ? "w-screen h-screen max-w-none sm:max-w-none max-h-none flex flex-col overflow-hidden m-0 rounded-none"
                    : "sm:max-w-[900px] max-h-[85vh] overflow-y-auto"}>
                    <DialogHeader className="pr-10 flex-row items-center justify-between space-y-0">
                        <DialogTitle>New Quote</DialogTitle>
                        <Button type="button" variant="outline" size="sm" onClick={() => setExpanded((v) => !v)} title={expanded ? "Shrink" : "Full screen"}>
                            {expanded ? <><Minimize2 className="h-3.5 w-3.5 mr-1" /> Shrink</> : <><Maximize2 className="h-3.5 w-3.5 mr-1" /> Expand</>}
                        </Button>
                    </DialogHeader>
                    <div className={expanded ? "space-y-4 py-2 flex-1 overflow-y-auto pr-2" : "space-y-4 py-2"}>
                        <div className="grid grid-cols-2 gap-4">
                            <div className="space-y-1.5">
                                <Label>Title</Label>
                                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Cement & Steel Rate Quote" />
                            </div>
                            <div className="space-y-1.5">
                                <Label>Valid Until</Label>
                                <Input type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
                            </div>
                        </div>
                        <div className="space-y-1.5">
                            <Label>Description</Label>
                            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional notes for the vendor" />
                        </div>

                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <Label className="text-sm font-semibold">Items — vendor will only fill in the Rate</Label>
                                <div>
                                    <Button type="button" variant="outline" size="sm" className="mr-2" onClick={() => downloadQuoteItemTemplate().catch(() => toast({ title: "Error", description: "Could not create the template.", variant: "destructive" }))}>
                                        <Download className="h-3.5 w-3.5 mr-1" /> Download Template
                                    </Button>
                                    <Button type="button" variant="outline" size="sm" onClick={() => setImportDialogOpen(true)}>
                                        <Upload className="h-3.5 w-3.5 mr-1" /> Import from Excel
                                    </Button>
                                </div>
                            </div>
                            <div className="overflow-x-auto border rounded-md">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Item</TableHead>
                                            <TableHead>Spec</TableHead>
                                            <TableHead className="w-[90px]">UOM</TableHead>
                                            <TableHead className="w-[90px]">Quantity</TableHead>
                                            <TableHead className="w-10" />
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {items.map((it, idx) => (
                                            <TableRow key={idx}>
                                                <TableCell className="min-w-[240px]">
                                                    <div className="flex items-center gap-1">
                                                        <Input value={it.itemName} onChange={(e) => setItem(idx, { itemName: e.target.value })} placeholder="Item name" />
                                                        <Button type="button" variant="outline" size="icon" className="shrink-0" title="Pick from Materials Master" onClick={() => openPickerForRow(idx)}>
                                                            <SearchIcon className="h-3.5 w-3.5" />
                                                        </Button>
                                                    </div>
                                                </TableCell>
                                                <TableCell className="min-w-[220px]"><Input value={it.spec} onChange={(e) => setItem(idx, { spec: e.target.value })} placeholder="Specification" /></TableCell>
                                                <TableCell className="w-[90px]"><Input className="px-2" value={it.uom} onChange={(e) => setItem(idx, { uom: e.target.value })} placeholder="e.g. Kg" /></TableCell>
                                                <TableCell className="w-[90px]">
                                                    <Input
                                                        className="px-2"
                                                        type="number"
                                                        min="0"
                                                        onKeyDown={(e) => ["-", "e", "E", "+"].includes(e.key) && e.preventDefault()}
                                                        onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                        value={it.quantity}
                                                        onChange={(e) => {
                                                            const val = parseFloat(e.target.value);
                                                            if (val < 0) return;
                                                            setItem(idx, { quantity: e.target.value })
                                                        }}
                                                    />
                                                </TableCell>
                                                <TableCell>
                                                    {items.length > 1 && (
                                                        <Button variant="ghost" size="icon" onClick={() => removeItem(idx)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                                                    )}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                            <Button variant="outline" size="sm" onClick={addItem}><Plus className="h-4 w-4 mr-1" /> Add Item</Button>
                            <p className="text-xs text-muted-foreground">Tip: click the search icon next to an item to pick it straight from the Materials Master (auto-fills unit &amp; spec).</p>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                        <Button onClick={create} disabled={saving}>Create Quote</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <MaterialPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} onPick={onMaterialPicked} />

            {/* Excel/CSV Import & Column Mapping Dialog */}
            <Dialog open={importDialogOpen} onOpenChange={(o) => {
                if (!o) {
                    setImportFileName(null);
                    setImportHeaders([]);
                    setImportRows([]);
                }
                setImportDialogOpen(o);
            }}>
                <DialogContent className="sm:max-w-[900px] max-h-[85vh] flex flex-col p-0 overflow-hidden">
                    <DialogHeader className="px-6 py-4 bg-slate-50 border-b">
                        <DialogTitle className="flex items-center gap-2">
                            <Upload className="w-5 h-5 text-emerald-600" />
                            Import and Map Excel Data
                        </DialogTitle>
                        <p className="text-xs text-muted-foreground">Upload any spreadsheet, tell us which column is which, and we'll fill in the items for you — no fixed column names required.</p>
                    </DialogHeader>

                    <div className="flex-1 overflow-y-auto p-6 space-y-6">
                        {!importFileName ? (
                            <div className="space-y-4">
                                <div className="flex flex-col items-center justify-center border-2 border-dashed rounded-xl p-10 bg-slate-50/50 hover:bg-emerald-50/20 hover:border-emerald-400 transition-all cursor-pointer relative group">
                                    <input
                                        type="file"
                                        accept=".xlsx,.xls,.csv"
                                        className="absolute inset-0 opacity-0 cursor-pointer"
                                        onChange={(e) => { const f = e.target.files?.[0]; if (f) handleImportFileSelect(f); }}
                                    />
                                    <div className="h-14 w-14 rounded-full bg-emerald-50 flex items-center justify-center mb-4 group-hover:scale-110 transition-transform">
                                        <Upload className="w-7 h-7 text-emerald-600" />
                                    </div>
                                    <p className="text-sm font-bold">Drag & Drop or Click to Select File</p>
                                    <p className="text-xs text-muted-foreground mt-1.5">Supports Microsoft Excel (.xlsx, .xls) and CSV</p>
                                </div>
                                <div className="p-3 bg-indigo-50/60 rounded-xl border border-indigo-100 text-[11px] text-indigo-700 leading-relaxed">
                                    <span className="font-bold">Flexible Mapping:</span> your file can have any column names/order. After uploading, you'll pick which column is the Item Name, Spec, UOM, and Quantity — the rest are ignored.
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl border border-emerald-100 bg-emerald-50/60">
                                    <p className="text-[11px] text-emerald-800">To avoid mapping issues, fill in our ready-made template and upload it here.</p>
                                    <Button type="button" variant="outline" size="sm" onClick={() => downloadQuoteItemTemplate().catch(() => toast({ title: "Error", description: "Could not create the template.", variant: "destructive" }))}>
                                        <Download className="h-3.5 w-3.5 mr-1" /> Download Template
                                    </Button>
                                </div>
                            </div>
                        ) : isParsingImport ? (
                            <div className="flex flex-col items-center justify-center py-20 space-y-3">
                                <Loader2 className="w-8 h-8 animate-spin text-emerald-600" />
                                <p className="text-sm font-medium">Reading file data...</p>
                            </div>
                        ) : (
                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                                {/* Column Mapping Selectors */}
                                <div className="lg:col-span-6 space-y-3">
                                    <div className="flex items-center justify-between pb-2 border-b">
                                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">Field Mapping</h3>
                                        <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-100 text-[10px]">Parsed: {importFileName}</Badge>
                                    </div>
                                    <div className="space-y-3">
                                        {[
                                            { key: "itemName", label: "Item Name", desc: "Which column has the item/material name", required: true },
                                            { key: "spec", label: "Spec / Specification", desc: "Which column has the item's specification" },
                                            { key: "uom", label: "UOM", desc: "Which column has the unit (Kg, Nos, sqft, etc.)" },
                                            { key: "quantity", label: "Quantity", desc: "Which column has the quantity (defaults to 1 if skipped)" },
                                            { key: "description", label: "Description", desc: "Which column has extra notes/description" },
                                        ].map((tf) => (
                                            <div key={tf.key} className="p-3 border rounded-lg bg-slate-50/50 flex flex-col md:flex-row md:items-center justify-between gap-2">
                                                <div className="space-y-0.5">
                                                    <Label className="text-xs font-bold flex items-center gap-1">
                                                        {tf.label}{tf.required && <span className="text-red-500">*</span>}
                                                    </Label>
                                                    <p className="text-[10px] text-muted-foreground">{tf.desc}</p>
                                                </div>
                                                <Select
                                                    value={String(importMappings[tf.key] ?? -1)}
                                                    onValueChange={(val) => setImportMappings((prev) => ({ ...prev, [tf.key]: Number(val) }))}
                                                >
                                                    <SelectTrigger className="w-full md:w-[200px] h-9 text-xs">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="-1" className="text-muted-foreground italic">Ignore Column</SelectItem>
                                                        {importHeaders.map((header, hIdx) => (
                                                            <SelectItem key={hIdx} value={String(hIdx)} className="text-xs">{header || `Column ${hIdx + 1}`}</SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {/* Live Preview */}
                                <div className="lg:col-span-6 space-y-3">
                                    <div className="flex items-center justify-between pb-2 border-b">
                                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">Live Preview</h3>
                                        <span className="text-[10px] text-muted-foreground font-medium">{importRows.length} row(s) detected</span>
                                    </div>
                                    <div className="border rounded-lg overflow-hidden bg-slate-50/30 h-[380px]">
                                        <div className="overflow-auto h-full">
                                            <table className="w-full text-left text-[11px] border-collapse">
                                                <thead className="bg-slate-100 sticky top-0">
                                                    <tr className="border-b">
                                                        {["itemName", "spec", "uom", "quantity", "description"].map((key) => {
                                                            if (importMappings[key] === -1 || importMappings[key] === undefined) return null;
                                                            const label = key === "itemName" ? "Item Name" : key === "uom" ? "UOM" : key === "quantity" ? "Qty" : key.charAt(0).toUpperCase() + key.slice(1);
                                                            return <th key={key} className="p-2 font-bold border-r">{label}</th>;
                                                        })}
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {importRows.length === 0 ? (
                                                        <tr><td className="p-8 text-center text-muted-foreground italic">No rows found.</td></tr>
                                                    ) : (
                                                        importRows.slice(0, 8).map((row, rIdx) => (
                                                            <tr key={rIdx} className="border-b bg-white">
                                                                {["itemName", "spec", "uom", "quantity", "description"].map((key) => {
                                                                    const colIdx = importMappings[key];
                                                                    if (colIdx === -1 || colIdx === undefined) return null;
                                                                    return (
                                                                        <td key={key} className="p-2 max-w-[120px] truncate border-r">
                                                                            {String(row[colIdx] ?? "") || <span className="text-slate-300 italic">empty</span>}
                                                                        </td>
                                                                    );
                                                                })}
                                                            </tr>
                                                        ))
                                                    )}
                                                    {importRows.length > 8 && (
                                                        <tr><td className="p-2 text-center text-[10px] text-muted-foreground italic">...and {importRows.length - 8} more row(s)</td></tr>
                                                    )}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                    <p className="text-[10px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg p-2">
                                        <span className="font-bold">Tip:</span> if Quantity isn't mapped, it defaults to 1 for every row — you can adjust it afterwards in the item table.
                                    </p>
                                </div>
                            </div>
                        )}
                    </div>

                    <DialogFooter className="bg-slate-50 p-4 border-t flex justify-between gap-2">
                        {importFileName ? (
                            <Button variant="outline" size="sm" className="mr-auto" disabled={isParsingImport} onClick={() => { setImportFileName(null); setImportHeaders([]); setImportRows([]); }}>
                                Clear File
                            </Button>
                        ) : <span />}
                        <div className="flex gap-2">
                            <Button variant="outline" onClick={() => setImportDialogOpen(false)} disabled={isParsingImport}>Cancel</Button>
                            <Button
                                onClick={applyImportMapping}
                                disabled={isParsingImport || !importFileName || importRows.length === 0 || importMappings.itemName === -1}
                                className="bg-emerald-600 hover:bg-emerald-700"
                            >
                                <Upload className="h-3.5 w-3.5 mr-1" /> Import {importRows.length > 0 ? `${importRows.length} ` : ""}Items
                            </Button>
                        </div>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}

// ------------------------------------------------------------------
// Edit Quote Dialog
// ------------------------------------------------------------------
function EditQuoteDialog({ quoteId, onOpenChange, onSaved }: { quoteId: string; onOpenChange: (o: boolean) => void; onSaved: () => void }) {
    const { toast } = useToast();
    const [title, setTitle] = useState("");
    const [description, setDescription] = useState("");
    const [validUntil, setValidUntil] = useState("");
    const [items, setItems] = useState<any[]>([]);
    const [saving, setSaving] = useState(false);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!quoteId) return;
        setLoading(true);
        apiFetch(`/api/fb/quotes/${quoteId}`)
            .then(res => res.json())
            .then(data => {
                setTitle(data.quote.title || "");
                setDescription(data.quote.description || "");
                setValidUntil(data.quote.valid_until ? data.quote.valid_until.split("T")[0] : "");
                setItems(data.items.map((i: any) => ({
                    id: i.id,
                    itemName: i.item_name,
                    description: i.description || "",
                    uom: i.uom || "",
                    quantity: i.quantity || 1,
                    spec: i.spec || ""
                })));
            })
            .catch(() => toast({ title: "Error", description: "Failed to load quote details", variant: "destructive" }))
            .finally(() => setLoading(false));
    }, [quoteId]);

    const setItem = (idx: number, patch: any) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    const addItem = () => setItems((prev) => [...prev, emptyItem()]);
    const removeItem = (idx: number) => setItems((prev) => prev.filter((_, i) => i !== idx));

    const save = async () => {
        if (!title.trim() || items.some((i) => !i.itemName.trim())) {
            toast({ title: "Missing info", description: "Title and every item name are required.", variant: "destructive" });
            return;
        }
        setSaving(true);
        try {
            const res = await apiFetch(`/api/fb/quotes/${quoteId}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title, description, validUntil: validUntil || null, items }),
            });
            if (!res.ok) throw new Error("Failed to save");
            toast({ title: "Quote saved successfully" });
            onOpenChange(false);
            onSaved();
        } catch (err: any) {
            toast({ title: "Error", description: err.message, variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={!!quoteId} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[900px] max-h-[85vh] overflow-y-auto">
                <DialogHeader><DialogTitle>Edit Quote</DialogTitle></DialogHeader>
                {loading ? (
                    <div className="py-12 flex flex-col items-center justify-center">
                        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground mb-4" />
                        <p className="text-sm text-muted-foreground">Loading quote...</p>
                    </div>
                ) : (
                    <div className="space-y-4 py-2">
                        <div className="grid grid-cols-2 gap-4">
                            <div className="space-y-1.5">
                                <Label>Title</Label>
                                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Cement & Steel Rate Quote" />
                            </div>
                            <div className="space-y-1.5">
                                <Label>Valid Until</Label>
                                <Input type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
                            </div>
                        </div>
                        <div className="space-y-1.5">
                            <Label>Description</Label>
                            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional notes for the vendor" />
                        </div>
                        <div className="space-y-2">
                            <Label className="text-sm font-semibold">Items</Label>
                            <div className="overflow-x-auto border rounded-md">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Item</TableHead>
                                            <TableHead>Spec</TableHead>
                                            <TableHead>UOM</TableHead>
                                            <TableHead>Quantity</TableHead>
                                            <TableHead className="w-10" />
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {items.map((it, idx) => (
                                            <TableRow key={idx}>
                                                <TableCell className="min-w-[200px]"><Input value={it.itemName} onChange={(e) => setItem(idx, { itemName: e.target.value })} placeholder="Item name" /></TableCell>
                                                <TableCell className="min-w-[160px]"><Input value={it.spec} onChange={(e) => setItem(idx, { spec: e.target.value })} placeholder="Specification" /></TableCell>
                                                <TableCell className="min-w-[100px]"><Input value={it.uom} onChange={(e) => setItem(idx, { uom: e.target.value })} placeholder="e.g. Kg" /></TableCell>
                                                <TableCell className="min-w-[100px]">
                                                    <Input
                                                        type="number"
                                                        min="0"
                                                        onKeyDown={(e) => ["-", "e", "E", "+"].includes(e.key) && e.preventDefault()}
                                                        onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                        value={it.quantity}
                                                        onChange={(e) => {
                                                            const val = parseFloat(e.target.value);
                                                            if (val < 0) return;
                                                            setItem(idx, { quantity: e.target.value });
                                                        }}
                                                    />
                                                </TableCell>
                                                <TableCell>
                                                    {items.length > 1 && (
                                                        <Button variant="ghost" size="icon" onClick={() => removeItem(idx)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                                                    )}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                            <Button variant="outline" size="sm" onClick={addItem}><Plus className="h-4 w-4 mr-1" /> Add Item</Button>
                        </div>
                    </div>
                )}
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button onClick={save} disabled={saving || loading}>Save Changes</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

// ------------------------------------------------------------------
// Project Comparison Quote (2nd quote type - fully separate from the
// standard quote flow above, nothing here touches it):
//
// Select up to 4 projects at once (side by side) -> for each project,
// only the shops actually sourced in its FINALIZED BOM version are
// listed -> pick a shop -> only that shop's materials from that BOM
// are listed (searchable) -> pick materials -> Create & Send, which
// auto-generates a no-login public link per vendor.
// ------------------------------------------------------------------
type BomShop = { key: string; shopId: string | null; shopName: string; itemCount: number; vendorId: string | null; vendorName: string | null; vendorCompany: string | null };
type BomMaterial = { materialId: string | null; name: string; unit: string; spec: string; quantity: number };

function ProjectComparisonQuoteDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void }) {
    const { toast } = useToast();
    const [title, setTitle] = useState("");
    const [projects, setProjects] = useState<any[]>([]);
    const [vendors, setVendors] = useState<any[]>([]); // fallback / manual "send to" list
    const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
    const [selectedVendors, setSelectedVendors] = useState<string[]>([]);
    const [saving, setSaving] = useState(false);
    const [resultLinks, setResultLinks] = useState<{ vendorId: string; vendorName: string; link: string }[] | null>(null);

    // projectId -> { loading, hasFinalBom, shops }
    const [bomByProject, setBomByProject] = useState<Record<string, { loading: boolean; hasFinalBom: boolean; shops: BomShop[] }>>({});
    // projectId -> [shopKey, ...] selected shops for that project
    const [selectedShops, setSelectedShops] = useState<Record<string, string[]>>({});
    // `${projectId}::${shopKey}` -> { loading, materials }
    const [materialsByShop, setMaterialsByShop] = useState<Record<string, { loading: boolean; materials: BomMaterial[] }>>({});
    // `${projectId}::${shopKey}` -> Set of picked material keys (materialId || name)
    const [pickedByShop, setPickedByShop] = useState<Record<string, Set<string>>>({});
    // `${projectId}::${shopKey}::${materialKey}` -> quantity override
    const [qtyOverrides, setQtyOverrides] = useState<Record<string, number>>({});
    // `${projectId}::${shopKey}` -> search text
    const [searchByShop, setSearchByShop] = useState<Record<string, string>>({});
    // `${projectId}::${shopKey}` -> text typed into the "add item manually" box
    const [customItemByShop, setCustomItemByShop] = useState<Record<string, string>>({});

    const fk = (projectId: string, shopKey: string) => `${projectId}::${shopKey}`;

    useEffect(() => {
        if (!open) return;
        setTitle("");
        setSelectedProjects([]);
        setSelectedVendors([]);
        setBomByProject({});
        setSelectedShops({});
        setMaterialsByShop({});
        setPickedByShop({});
        setQtyOverrides({});
        setSearchByShop({});
        setResultLinks(null);
        apiFetch("/api/fb/projects").then((r) => r.json()).then((d) => setProjects(d.projects || [])).catch(() => { });
        apiFetch("/api/fb/vendors").then((r) => r.json()).then((d) => setVendors(d.vendors || [])).catch(() => { });
    }, [open]);

    const loadShopsForProject = (projectId: string) => {
        setBomByProject((prev) => ({ ...prev, [projectId]: { loading: true, hasFinalBom: false, shops: [] } }));
        apiFetch(`/api/fb/projects/${projectId}/bom-shops`)
            .then((r) => r.json())
            .then((d) => setBomByProject((prev) => ({ ...prev, [projectId]: { loading: false, hasFinalBom: !!d.hasFinalBom, shops: d.shops || [] } })))
            .catch(() => setBomByProject((prev) => ({ ...prev, [projectId]: { loading: false, hasFinalBom: false, shops: [] } })));
    };

    const toggleProject = (id: string) => {
        setSelectedProjects((prev) => {
            if (prev.includes(id)) {
                setSelectedShops((sp) => { const n = { ...sp }; delete n[id]; return n; });
                return prev.filter((x) => x !== id);
            }
            if (prev.length >= 4) {
                toast({ title: "Limit reached", description: "You can select up to 4 projects at a time.", variant: "destructive" });
                return prev;
            }
            if (!bomByProject[id]) loadShopsForProject(id);
            return [...prev, id];
        });
    };

    const toggleShop = (projectId: string, shop: BomShop) => {
        setSelectedShops((prev) => {
            const cur = prev[projectId] || [];
            const next = cur.includes(shop.key) ? cur.filter((x) => x !== shop.key) : [...cur, shop.key];
            return { ...prev, [projectId]: next };
        });
        const key = fk(projectId, shop.key);
        const alreadyLoaded = materialsByShop[key]?.materials?.length > 0;
        if (!alreadyLoaded) {
            setMaterialsByShop((prev) => ({ ...prev, [key]: { loading: true, materials: [] } }));
            apiFetch(`/api/fb/projects/${projectId}/bom-materials?shop=${encodeURIComponent(shop.key)}`)
                .then((r) => r.json())
                .then((d) => setMaterialsByShop((prev) => ({ ...prev, [key]: { loading: false, materials: d.materials || [] } })))
                .catch(() => setMaterialsByShop((prev) => ({ ...prev, [key]: { loading: false, materials: [] } })));
        }
        // If this shop's owner has a real vendor login, pre-select them to send to (still editable below).
        if (shop.vendorId) setSelectedVendors((prev) => (prev.includes(shop.vendorId!) ? prev : [...prev, shop.vendorId!]));
    };

    const toggleMaterial = (projectId: string, shopKey: string, materialKey: string) => {
        const key = fk(projectId, shopKey);
        setPickedByShop((prev) => {
            const set = new Set(prev[key] || []);
            if (set.has(materialKey)) set.delete(materialKey); else set.add(materialKey);
            return { ...prev, [key]: set };
        });
    };

    const toggleVendor = (id: string) => setSelectedVendors((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

    // Lets the admin add a line item by hand (e.g. a material that isn't in the shop's
    // BOM list) instead of only being able to pick from the existing checkbox list.
    const addCustomMaterial = (projectId: string, shopKey: string) => {
        const key = fk(projectId, shopKey);
        const name = (customItemByShop[key] || "").trim();
        if (!name) return;
        const materialId = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        setMaterialsByShop((prev) => {
            const existing = prev[key]?.materials || [];
            return { ...prev, [key]: { loading: false, materials: [...existing, { materialId, name, unit: "", spec: "", quantity: 1 }] } };
        });
        setPickedByShop((prev) => {
            const set = new Set(prev[key] || []);
            set.add(materialId);
            return { ...prev, [key]: set };
        });
        setCustomItemByShop((prev) => ({ ...prev, [key]: "" }));
    };

    // Flatten everything picked, across all 4 project columns, into quote line items.
    const buildItems = () => {
        const items: { itemName: string; uom: string; spec: string; quantity: number; description: string }[] = [];
        for (const projectId of selectedProjects) {
            const project = projects.find((p) => p.id === projectId);
            for (const shopKey of selectedShops[projectId] || []) {
                const key = fk(projectId, shopKey);
                const shop = (bomByProject[projectId]?.shops || []).find((s) => s.key === shopKey);
                const mats = materialsByShop[key]?.materials || [];
                const picked = pickedByShop[key] || new Set<string>();
                mats.forEach((m) => {
                    const mKey = m.materialId || m.name;
                    if (!picked.has(mKey)) return;
                    const qtyKey = `${key}::${mKey}`;
                    items.push({
                        itemName: m.name,
                        uom: m.unit || "",
                        spec: m.spec || "",
                        quantity: qtyOverrides[qtyKey] ?? m.quantity ?? 1,
                        description: `${project?.name || "Project"} • ${shop?.shopName || "Shop"}`,
                    });
                });
            }
        }
        return items;
    };

    const totalPicked = selectedProjects.reduce((sum, pid) => sum + (selectedShops[pid] || []).reduce((s2, sk) => s2 + (pickedByShop[fk(pid, sk)]?.size || 0), 0), 0);

    const createQuote = async () => {
        if (!title.trim() || selectedProjects.length === 0) {
            return toast({ title: "Validation Error", description: "Title and at least 1 project are required.", variant: "destructive" });
        }
        const items = buildItems();
        if (items.length === 0) {
            return toast({ title: "Validation Error", description: "Select at least 1 material.", variant: "destructive" });
        }
        setSaving(true);
        try {
            const createRes = await apiFetch("/api/fb/quotes", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    title,
                    description: `Project comparison quote`,
                    quoteKind: "project_comparison",
                    projectIds: selectedProjects,
                    items,
                }),
            });
            if (!createRes.ok) throw new Error();

            toast({ title: "Quote created", description: `Project comparison quote created successfully.` });
            onCreated();
            onOpenChange(false);
        } catch {
            toast({ title: "Error", description: "Failed to create this quote", variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="w-screen h-screen max-w-none max-h-none flex flex-col overflow-hidden m-0 rounded-none">
                <DialogHeader>
                    <DialogTitle>Project Comparison Quote</DialogTitle>
                </DialogHeader>

                <div className="space-y-4 py-2 flex-1 overflow-y-auto pr-2">
                    <div className="space-y-1.5">
                        <Label>Quote Title</Label>
                        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Q3 Steel Comparison" />
                    </div>

                    <div className="space-y-2">
                        <Label className="text-sm font-semibold flex items-center gap-1.5"><FolderKanban className="h-4 w-4" /> Select Projects (up to 4)</Label>
                        <Popover>
                            <PopoverTrigger asChild>
                                <Button variant="outline" className="w-full justify-between font-normal">
                                    {selectedProjects.length > 0 ? `${selectedProjects.length} project(s) selected` : "Select projects..."}
                                    <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
                                <Command>
                                    <CommandInput placeholder="Search projects..." />
                                    <CommandList>
                                        <CommandEmpty>No project found.</CommandEmpty>
                                        <CommandGroup>
                                            {projects.map((p) => (
                                                <CommandItem
                                                    key={p.id}
                                                    onSelect={() => toggleProject(p.id)}
                                                >
                                                    <Check className={`mr-2 h-4 w-4 ${selectedProjects.includes(p.id) ? "opacity-100" : "opacity-0"}`} />
                                                    <span className="flex-1 truncate">{p.name} {p.client ? <span className="text-muted-foreground">({p.client})</span> : ""}</span>
                                                    {p.has_final_bom && <Badge variant="secondary" className="text-[10px] ml-2">Final BOM</Badge>}
                                                </CommandItem>
                                            ))}
                                        </CommandGroup>
                                    </CommandList>
                                </Command>
                            </PopoverContent>
                        </Popover>
                        {selectedProjects.length > 0 && (
                            <div className="flex flex-wrap gap-2 pt-2">
                                {selectedProjects.map(id => {
                                    const p = projects.find(x => x.id === id);
                                    return p ? (
                                        <Badge key={id} variant="secondary" className="text-sm py-1 px-2 flex items-center gap-1 bg-secondary/40">
                                            {p.name}
                                            <X className="h-3 w-3 cursor-pointer hover:text-destructive" onClick={() => toggleProject(id)} />
                                        </Badge>
                                    ) : null;
                                })}
                            </div>
                        )}
                    </div>

                    {selectedProjects.length > 0 && (
                        <div className="space-y-4 flex-1 flex flex-col min-h-0">
                            {/* Top Section: Available Shops */}
                            <div className="space-y-2 shrink-0">
                                <Label className="text-sm font-semibold flex items-center gap-1.5"><FolderKanban className="h-4 w-4" /> Available Shops from Selected Projects</Label>
                                <div className="flex flex-wrap gap-4 border rounded-md p-3 bg-secondary/5 max-h-[160px] overflow-y-auto">
                                    {selectedProjects.map((projectId) => {
                                        const project = projects.find((p) => p.id === projectId);
                                        const bom = bomByProject[projectId];
                                        if (!bom) return null;
                                        return (
                                            <div key={projectId} className="space-y-1.5 min-w-[200px] flex-1 max-w-[300px]">
                                                <p className="text-xs font-semibold text-muted-foreground truncate" title={project?.name}>{project?.name}</p>
                                                {bom.loading ? (
                                                    <p className="text-xs">Loading...</p>
                                                ) : !bom.hasFinalBom ? (
                                                    <p className="text-[11px] text-muted-foreground">No finalized BOM.</p>
                                                ) : bom.shops.length === 0 ? (
                                                    <p className="text-[11px] text-muted-foreground">No shops.</p>
                                                ) : (
                                                    <div className="flex flex-col gap-1 max-h-[100px] overflow-y-auto pr-1">
                                                        {bom.shops.map(shop => {
                                                            const isChecked = (selectedShops[projectId] || []).includes(shop.key);
                                                            return (
                                                                <label key={shop.key} className="flex items-center gap-1.5 text-xs cursor-pointer hover:bg-secondary/20 p-1 rounded">
                                                                    <Checkbox checked={isChecked} onCheckedChange={() => toggleShop(projectId, shop)} />
                                                                    <span className="truncate flex-1" title={shop.shopName}>{shop.vendorName ? `${shop.vendorName} ` : ""}({shop.shopName})</span>
                                                                    <Badge variant="outline" className="text-[9px] shrink-0 bg-background">{shop.itemCount}</Badge>
                                                                </label>
                                                            )
                                                        })}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* Bottom Section: Selected Shops Grid */}
                            <div className="space-y-2 flex-1 flex flex-col min-h-0">
                                <div className="flex items-center justify-between shrink-0">
                                    <Label className="text-sm font-semibold flex items-center gap-1.5"><Package className="h-4 w-4" /> Selected Shops &amp; Materials to Compare</Label>
                                    <p className="text-xs text-muted-foreground">{totalPicked} material line(s) selected.</p>
                                </div>
                                <div className="grid gap-3 flex-1 overflow-y-auto items-start grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 pb-4 px-1">
                                    {selectedProjects.flatMap(projectId => {
                                        const project = projects.find(p => p.id === projectId);
                                        const bom = bomByProject[projectId];
                                        if (!bom || !bom.shops) return [];

                                        return bom.shops.filter(shop => (selectedShops[projectId] || []).includes(shop.key)).map(shop => {
                                            const key = fk(projectId, shop.key);
                                            const matState = materialsByShop[key];
                                            const search = (searchByShop[key] || "").toLowerCase();
                                            const filteredMats = (matState?.materials || []).filter((m) => !search || m.name.toLowerCase().includes(search));
                                            const picked = pickedByShop[key] || new Set<string>();

                                            return (
                                                <div key={key} className="border rounded-md p-2 space-y-2 flex flex-col bg-card shadow-sm h-[400px]">
                                                    <div className="flex flex-col space-y-1 border-b pb-2 shrink-0">
                                                        <p className="text-[10px] font-semibold text-muted-foreground truncate uppercase tracking-wider" title={project?.name}>{project?.name}</p>
                                                        <div className="flex items-center justify-between">
                                                            <span className="text-sm font-bold truncate flex-1 pr-2" title={shop.shopName}>
                                                                {shop.vendorName ? `${shop.vendorName} ` : ""}({shop.shopName})
                                                            </span>
                                                            <Button variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground hover:text-destructive shrink-0" onClick={() => toggleShop(projectId, shop)}>
                                                                <Trash2 className="h-3.5 w-3.5" />
                                                            </Button>
                                                        </div>
                                                    </div>
                                                    <div className="relative shrink-0">
                                                        <SearchIcon className="h-3.5 w-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
                                                        <Input
                                                            className="h-8 pl-7 text-xs bg-secondary/10"
                                                            placeholder="Search materials…"
                                                            value={searchByShop[key] || ""}
                                                            onChange={(e) => setSearchByShop((prev) => ({ ...prev, [key]: e.target.value }))}
                                                        />
                                                    </div>
                                                    <div className="flex items-center gap-1 shrink-0">
                                                        <Input
                                                            className="h-8 text-xs bg-secondary/10"
                                                            placeholder="Or type an item name manually…"
                                                            value={customItemByShop[key] || ""}
                                                            onChange={(e) => setCustomItemByShop((prev) => ({ ...prev, [key]: e.target.value }))}
                                                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addCustomMaterial(projectId, shop.key); } }}
                                                        />
                                                        <Button
                                                            type="button"
                                                            variant="outline"
                                                            size="icon"
                                                            className="h-8 w-8 shrink-0"
                                                            title="Add this item"
                                                            disabled={!(customItemByShop[key] || "").trim()}
                                                            onClick={() => addCustomMaterial(projectId, shop.key)}
                                                        >
                                                            <Plus className="h-3.5 w-3.5" />
                                                        </Button>
                                                    </div>
                                                    <div className="flex-1 overflow-y-auto space-y-1 pr-1">
                                                        {matState?.loading ? (
                                                            <div className="flex items-center justify-center h-20">
                                                                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                                                            </div>
                                                        ) : filteredMats.length === 0 ? (
                                                            <p className="text-xs text-muted-foreground text-center py-4">No materials found.</p>
                                                        ) : (
                                                            filteredMats.map((m) => {
                                                                const mKey = m.materialId || m.name;
                                                                const qtyKey = `${key}::${mKey}`;
                                                                const isPicked = picked.has(mKey);
                                                                return (
                                                                    <label key={mKey} className={`flex items-start gap-2 text-xs p-1.5 rounded-md cursor-pointer border transition-colors ${isPicked ? 'bg-primary/5 border-primary/30' : 'hover:bg-secondary/20 border-transparent'}`}>
                                                                        <Checkbox className="mt-0.5" checked={isPicked} onCheckedChange={() => toggleMaterial(projectId, shop.key, mKey)} />
                                                                        <div className="flex-1 min-w-0">
                                                                            <p className="truncate font-medium text-[11px]" title={m.name}>{m.name}</p>
                                                                            <p className="text-[10px] text-muted-foreground truncate" title={m.spec}>{m.spec || "No spec"} • {m.unit || "—"}</p>
                                                                        </div>
                                                                        {isPicked && (
                                                                            <Input
                                                                                type="number"
                                                                                className="h-6 w-16 text-[11px] px-1 bg-background shrink-0 text-center"
                                                                                value={qtyOverrides[qtyKey] ?? m.quantity}
                                                                                onChange={(e) => setQtyOverrides((prev) => ({ ...prev, [qtyKey]: Number(e.target.value) }))}
                                                                                onClick={(e) => e.stopPropagation()}
                                                                                onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                                            />
                                                                        )}
                                                                    </label>
                                                                );
                                                            })
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        });
                                    })}
                                    {totalPicked === 0 && selectedProjects.length > 0 && Object.keys(selectedShops).length === 0 && (
                                        <div className="col-span-full text-center py-10 border-2 border-dashed rounded-lg text-muted-foreground">
                                            <Package className="h-8 w-8 mx-auto mb-2 opacity-50" />
                                            <p className="text-sm">Select shops from the available list above to view their materials.</p>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )}
                </div>
                <DialogFooter className="mt-4 shrink-0">
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button onClick={createQuote} disabled={saving}>
                        {saving ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Save className="h-4 w-4 mr-1" />}
                        Create Quote
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function SendQuoteDialog({ quote, open, onOpenChange, onSent }: { quote: any; open: boolean; onOpenChange: (o: boolean) => void; onSent: () => void }) {
    const { toast } = useToast();
    const [vendors, setVendors] = useState<any[]>([]);
    const [selected, setSelected] = useState<string[]>([]);
    const [existingLinks, setExistingLinks] = useState<{ vendorId: string; vendorName: string; link: string }[]>([]);
    const [loading, setLoading] = useState(false);

    const buildLink = (token: string) => `${window.location.origin}/q/${token}`;

    const load = () => {
        setLoading(true);
        Promise.all([
            apiFetch("/api/fb/vendors").then((r) => r.json()),
            apiFetch(`/api/fb/quotes/${quote.id}`).then((r) => r.json()),
        ])
            .then(([vendorsRes, quoteRes]) => {
                setVendors(vendorsRes.vendors || []);
                const links = (quoteRes.recipients || [])
                    .filter((r: any) => !!r.token)
                    .map((r: any) => ({
                        vendorId: r.vendor_id,
                        vendorName: r.full_name || r.username || r.vendor_id,
                        link: buildLink(r.token),
                    }));
                setExistingLinks(links);
            })
            .catch(() => { })
            .finally(() => setLoading(false));
    };

    useEffect(() => {
        if (open) {
            setSelected([]);
            load();
        }
    }, [open, quote?.id]);

    // Don't re-offer vendors that already have a link - keep the checkbox list for new recipients only.
    const alreadySentIds = new Set(existingLinks.map((l) => l.vendorId));
    const availableVendors = vendors.filter((v) => !alreadySentIds.has(v.id));

    const toggle = (id: string) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

    const copyLink = (link: string) => {
        navigator.clipboard.writeText(link);
        toast({ title: "Copied" });
    };

    const send = async () => {
        if (selected.length === 0) {
            toast({ title: "Select at least one vendor", variant: "destructive" });
            return;
        }
        const res = await apiFetch(`/api/fb/quotes/${quote.id}/send`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ vendorIds: selected }),
        });
        if (res.ok) {
            toast({ title: "Quote sent", description: `Sent to ${selected.length} vendor(s).` });
            setSelected([]);
            load(); // reload so the newly sent vendors show up with a Copy button too
            onSent();
        } else {
            toast({ title: "Error", description: "Failed to send quote", variant: "destructive" });
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[500px] max-h-[80vh] overflow-y-auto">
                <DialogHeader><DialogTitle>Send Quote to Vendors</DialogTitle></DialogHeader>
                <div className="space-y-4 py-2">
                    {existingLinks.length > 0 && (
                        <div className="space-y-2">
                            <Label className="text-sm font-semibold">Already sent — copy &amp; share anytime</Label>
                            <div className="space-y-2">
                                {existingLinks.map((l) => (
                                    <div key={l.vendorId} className="flex items-center justify-between border rounded-md p-2">
                                        <div>
                                            <p className="text-sm font-medium">{l.vendorName}</p>
                                            <p className="text-xs text-muted-foreground break-all">{l.link}</p>
                                        </div>
                                        <Button variant="outline" size="sm" onClick={() => copyLink(l.link)}>
                                            <Copy className="h-3.5 w-3.5 mr-1" /> Copy
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    <div className="space-y-2">
                        <Label className="text-sm font-semibold">{existingLinks.length > 0 ? "Send to more vendors" : "Select vendors"}</Label>
                        {loading ? (
                            <p className="text-sm text-muted-foreground">Loading…</p>
                        ) : availableVendors.length === 0 ? (
                            <p className="text-sm text-muted-foreground">{existingLinks.length > 0 ? "Sent to every vendor already." : "No vendors found."}</p>
                        ) : (
                            availableVendors.map((v) => (
                                <div key={v.id} className="flex items-center gap-2 border rounded-md p-2">
                                    <Checkbox checked={selected.includes(v.id)} onCheckedChange={() => toggle(v.id)} />
                                    <div>
                                        <p className="text-sm font-medium">{v.fullName || v.username}</p>
                                        {v.companyName && <p className="text-xs text-muted-foreground">{v.companyName}</p>}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
                    {availableVendors.length > 0 && (
                        <Button onClick={send}><Send className="h-4 w-4 mr-1" /> Send</Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function QuoteComparisonView({ quoteId, onBack }: { quoteId: string; onBack: () => void }) {
    const [items, setItems] = useState<any[]>([]);
    const [responses, setResponses] = useState<any[]>([]);
    const [quote, setQuote] = useState<any>(null);
    const [recipients, setRecipients] = useState<any[]>([]);
    const [downloading, setDownloading] = useState(false);
    const [submitRatesOpen, setSubmitRatesOpen] = useState(false);
    const pdfRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        apiFetch(`/api/fb/quotes/${quoteId}`).then((r) => r.json()).then((d) => { setQuote(d.quote); setRecipients(d.recipients || []); });
        apiFetch(`/api/fb/quotes/${quoteId}/comparison`).then((r) => r.json()).then((d) => { setItems(d.items || []); setResponses(d.responses || []); });
    }, [quoteId]);

    const vendorIds = Array.from(new Set(responses.map((r) => r.vendor_id)));
    const vendorLabel = (vid: string) => {
        const r = responses.find((x) => x.vendor_id === vid);
        return r?.full_name || r?.username || vid;
    };

    // Lowest rate per item, so the PDF/screen can flag the best price for each row.
    const lowestVendorForItem = (itemId: string): string | null => {
        let best: { vid: string; rate: number } | null = null;
        for (const vid of vendorIds) {
            const r = responses.find((x) => x.item_id === itemId && x.vendor_id === vid);
            if (r?.rate == null) continue;
            const rate = Number(r.rate);
            if (!best || rate < best.rate) best = { vid, rate };
        }
        return best?.vid ?? null;
    };

    // Some vendors can share the same display name (e.g. two "Ravi" shops), which would
    // otherwise collide as the same "Ravi - Rate" column key and silently overwrite each
    // other's data in the exported sheet. Make every vendor's column header unique.
    const uniqueVendorLabels = (() => {
        const counts: Record<string, number> = {};
        const labels: Record<string, string> = {};
        vendorIds.forEach((vid) => {
            const base = vendorLabel(vid) || "Vendor";
            counts[base] = (counts[base] || 0) + 1;
            labels[vid] = counts[base] > 1 ? `${base} (${counts[base]})` : base;
        });
        return labels;
    })();

    const downloadExcel = () => {
        const rows = items.map((it) => {
            const row: Record<string, any> = { Item: it.item_name, Qty: it.quantity, UOM: it.uom };
            vendorIds.forEach((vid) => {
                const r = responses.find((x) => x.item_id === it.id && x.vendor_id === vid);
                const vName = uniqueVendorLabels[vid];
                row[`${vName} - Rate`] = r?.rate ?? "";
                row[`${vName} - Amount`] = r?.amount ?? "";
            });
            return row;
        });
        // Build the header explicitly (rather than letting json_to_sheet infer it) so every
        // vendor's Rate/Amount pair is always included, even if some rows have no header keys.
        const header = ["Item", "Qty", "UOM"];
        vendorIds.forEach((vid) => {
            const vName = uniqueVendorLabels[vid];
            header.push(`${vName} - Rate`, `${vName} - Amount`);
        });
        const ws = XLSX.utils.json_to_sheet(rows, { header });
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Comparison");
        XLSX.writeFile(wb, `${quote?.title || "Quote"}-Comparison.xlsx`);
    };

    const downloadPdf = () => {
        const el = pdfRef.current;
        if (!el) return;
        setDownloading(true);
        const orientation: "landscape" | "portrait" = vendorIds.length > 2 ? "landscape" : "portrait";
        const pdfOptions: any = {
            margin: [10, 8, 10, 8],
            filename: `${quote?.title || "Quote"}-Comparison.pdf`,
            image: { type: "jpeg", quality: 1.0 },
            html2canvas: {
                scale: 3, // Increased scale for sharper (less dim) text
                useCORS: true,
                backgroundColor: "#ffffff",
                scrollX: 0,
                scrollY: 0,
                windowWidth: el.scrollWidth,
                windowHeight: el.scrollHeight,
            },
            jsPDF: { unit: "mm", format: "a4", orientation },
            pagebreak: { mode: ["css", "legacy"] },
        };
        html2pdf()
            .set(pdfOptions)
            .from(el)
            .save()
            .then(() => setDownloading(false))
            .catch(() => setDownloading(false));
    };

    // Dynamic width based on vendor count to prevent extreme stretching if only 1 vendor
    const pdfContainerWidth = vendorIds.length > 4 ? "1500px" : vendorIds.length <= 1 ? "800px" : "1100px";

    const pdfTable = (
        <div style={{ position: "absolute", left: "-9999px", top: "-9999px" }}>
            <div ref={pdfRef} style={{ width: pdfContainerWidth, background: "#ffffff", padding: "24px", fontFamily: "Arial, Helvetica, sans-serif", color: "#000000" }}>
                <div style={{ textAlign: "center", marginBottom: "18px", borderBottom: "2px solid #000000", paddingBottom: "12px" }}>
                    <div style={{ fontSize: "20px", fontWeight: 700, marginBottom: "4px" }}>{quote?.title || "Quote"}</div>
                    <div style={{ fontSize: "11px", color: "#333333" }}>
                        Quote # {quote?.quote_number || "—"} &nbsp;•&nbsp; Rate Comparison Sheet &nbsp;•&nbsp; Generated {new Date().toLocaleDateString()}
                    </div>
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                        <tr>
                            <th rowSpan={2} style={{ ...pdfThStyle, textAlign: "left", width: vendorIds.length <= 1 ? "40%" : "26%" }}>Item</th>
                            <th rowSpan={2} style={{ ...pdfThStyle, textAlign: "center", width: "10%" }}>Qty</th>
                            {vendorIds.map((vid) => (
                                <th key={vid} colSpan={2} style={{ ...pdfThStyle, textAlign: "center" }}>{uniqueVendorLabels[vid]}</th>
                            ))}
                        </tr>
                        <tr>
                            {vendorIds.map((vid) => [
                                <th key={`${vid}-rate`} style={{ ...pdfThStyle, textAlign: "center", fontSize: "10px", background: "#334155" }}>Rate</th>,
                                <th key={`${vid}-amt`} style={{ ...pdfThStyle, textAlign: "center", fontSize: "10px", background: "#334155" }}>Amount</th>
                            ])}
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((it, idx) => {
                            const best = lowestVendorForItem(it.id);
                            return (
                                <tr key={it.id} style={{ background: idx % 2 === 0 ? "#ffffff" : "#f8fafc", pageBreakInside: "avoid", breakInside: "avoid" }}>
                                    <td style={{ ...pdfTdStyle, textAlign: "left", fontWeight: 600 }}>{it.item_name}</td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center" }}>{it.quantity} {it.uom}</td>
                                    {vendorIds.map((vid) => {
                                        const r = responses.find((x) => x.item_id === it.id && x.vendor_id === vid);
                                        const isBest = best === vid && r?.rate != null;
                                        const baseStyle = {
                                            ...pdfTdStyle,
                                            textAlign: "center" as const,
                                            fontWeight: isBest ? 700 : 400,
                                            background: isBest ? "#bbf7d0" : "transparent",
                                            color: isBest ? "#14532d" : "inherit",
                                        };
                                        return [
                                            <td key={`${vid}-rate`} style={baseStyle}>{r?.rate != null ? `₹${r.rate}` : "—"}</td>,
                                            <td key={`${vid}-amt`} style={baseStyle}>{r?.amount != null ? `₹${r.amount}` : "—"}</td>
                                        ];
                                    })}
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
                <div style={{ marginTop: "14px", fontSize: "10px", color: "#555555" }}>
                    Highlighted cell = lowest rate for that item. Values shown as Rate (Total Amount).
                </div>
            </div>
        </div>
    );

    return (
        <Card className="tg-card">
            <CardHeader className="flex flex-row items-center justify-between">
                <div>
                    <CardTitle>Rate Comparison — {quote?.title}</CardTitle>
                    <CardDescription>Compare rates submitted by each vendor for this quote.</CardDescription>
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setSubmitRatesOpen(true)}
                        disabled={responses.length === 0}
                        className="border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                    >
                        <ShieldCheck className="h-4 w-4 mr-1" /> Submit Rates to Materials
                    </Button>
                    <Button variant="outline" size="sm" onClick={downloadExcel}><FileSpreadsheet className="h-4 w-4 mr-1" /> Excel</Button>
                    <Button variant="outline" size="sm" onClick={downloadPdf} disabled={downloading}>
                        {downloading ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Download className="h-4 w-4 mr-1" />} PDF
                    </Button>
                    <Button variant="ghost" onClick={onBack}><ArrowLeft className="h-4 w-4 mr-1" /> Back</Button>
                </div>
            </CardHeader>
            <CardContent>
                {recipients.some((r) => r.token) && (
                    <div className="mb-4 space-y-1">
                        <p className="text-xs font-semibold text-muted-foreground">Shareable links sent to vendors:</p>
                        {recipients.filter((r) => r.token).map((r) => (
                            <div key={r.id} className="flex items-center gap-2 text-xs">
                                <LinkIcon className="h-3 w-3 text-muted-foreground" />
                                <span>{r.full_name || r.username}:</span>
                                <code className="bg-muted px-1 rounded">{`${window.location.origin}/q/${r.token}`}</code>
                                <Button
                                    variant="ghost" size="icon" className="h-5 w-5"
                                    onClick={() => navigator.clipboard.writeText(`${window.location.origin}/q/${r.token}`)}
                                >
                                    <Copy className="h-3 w-3" />
                                </Button>
                            </div>
                        ))}
                    </div>
                )}
                <div id="quote-comparison-content" className="bg-white">
                    {vendorIds.length === 0 ? (
                        <p className="text-sm text-muted-foreground py-8 text-center">No vendor has responded yet.</p>
                    ) : (
                        <div className="overflow-x-auto border rounded-md">
                            <Table>
                                <TableHeader>
                                    <TableRow className="bg-slate-100 hover:bg-slate-100">
                                        <TableHead rowSpan={2} className="border-r font-semibold text-slate-900 border-b">Item</TableHead>
                                        <TableHead rowSpan={2} className="border-r font-semibold text-slate-900 text-center border-b">Qty</TableHead>
                                        {vendorIds.map((vid, i) => (
                                            <TableHead key={vid} colSpan={2} className={`font-semibold text-slate-900 text-center border-b ${i < vendorIds.length - 1 ? "border-r" : ""}`}>{vendorLabel(vid)}</TableHead>
                                        ))}
                                    </TableRow>
                                    <TableRow className="bg-slate-50 hover:bg-slate-50">
                                        {vendorIds.map((vid, i) => [
                                            <TableHead key={`${vid}-rate`} className="font-semibold text-slate-600 text-center text-xs border-r border-b">Rate</TableHead>,
                                            <TableHead key={`${vid}-amt`} className={`font-semibold text-slate-600 text-center text-xs border-b ${i < vendorIds.length - 1 ? "border-r" : ""}`}>Amount</TableHead>
                                        ])}
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {items.map((it) => {
                                        const best = lowestVendorForItem(it.id);
                                        return (
                                            <TableRow key={it.id}>
                                                <TableCell className="font-medium border-r">{it.item_name}</TableCell>
                                                <TableCell className="border-r text-center">{it.quantity} {it.uom}</TableCell>
                                                {vendorIds.map((vid, i) => {
                                                    const r = responses.find((x) => x.item_id === it.id && x.vendor_id === vid);
                                                    const isBest = best === vid && r?.rate != null;
                                                    const isLast = i === vendorIds.length - 1;
                                                    return [
                                                        <TableCell key={`${vid}-rate`} className={`text-center border-r ${isBest ? "bg-green-200 text-green-900 font-bold" : ""}`}>
                                                            {r?.rate != null ? `₹${r.rate}` : "—"}
                                                        </TableCell>,
                                                        <TableCell key={`${vid}-amt`} className={`text-center ${isLast ? "" : "border-r"} ${isBest ? "bg-green-200 text-green-900 font-bold" : ""}`}>
                                                            {r?.amount != null ? `₹${r.amount}` : "—"}
                                                        </TableCell>
                                                    ];
                                                })}
                                            </TableRow>
                                        );
                                    })}
                                </TableBody>
                            </Table>
                        </div>
                    )}
                </div>
                {vendorIds.length > 0 && createPortal(pdfTable, document.body)}
                <QuoteMaterialSubmitDialog open={submitRatesOpen} onOpenChange={setSubmitRatesOpen} quoteIds={[quoteId]} />
            </CardContent>
        </Card>
    );
}

const pdfThStyle: CSSProperties = {
    border: "1px solid #334155",
    padding: "8px 10px",
    background: "#1e293b",
    color: "#ffffff",
    fontWeight: 700,
};

const pdfTdStyle: CSSProperties = {
    border: "1px solid #cbd5e1",
    padding: "7px 10px",
};

// Drop this in as a tab anywhere (e.g. inside Form Builder) - no page/Layout wrapper of its own.
// ------------------------------------------------------------------
// BOM Vendor Quote detail (admin review) - for quote_kind === 'bom_vendor'
// quotes created via Generate BOM -> Generate Quote. Shows original vs
// vendor-updated rates, full audit trail, and export/share options.
// ------------------------------------------------------------------
function BomVendorQuoteDetail({ quoteId, onBack }: { quoteId: string; onBack: () => void }) {
    const { toast } = useToast();
    const [quote, setQuote] = useState<any>(null);
    const [items, setItems] = useState<any[]>([]);
    const [history, setHistory] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [downloading, setDownloading] = useState(false);
    const [submitRatesOpen, setSubmitRatesOpen] = useState(false);
    const pdfRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        setLoading(true);
        Promise.all([
            apiFetch(`/api/fb/quotes/${quoteId}`).then((r) => r.json()),
            apiFetch(`/api/fb/quotes/${quoteId}/history`).then((r) => r.json()),
        ])
            .then(([q, h]) => { setQuote(q.quote); setItems(q.items || []); setHistory(h.history || []); })
            .finally(() => setLoading(false));
    }, [quoteId]);

    const num = (v: any) => Number(v) || 0;
    const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

    const totals = items.reduce((acc, it) => {
        const qty = num(it.quantity);
        acc.original += qty * num(it.original_rate);
        acc.vendor += qty * num(it.vendor_rate);
        return acc;
    }, { original: 0, vendor: 0 });

    const getLink = () => `${window.location.origin}/quote/bom/${quote?.open_token}`;

    const copyLink = () => {
        navigator.clipboard?.writeText(getLink());
        toast({ title: "Link copied", description: getLink() });
    };

    const sendWhatsApp = () => {
        const text = `Quote ${quote?.quote_number} for ${quote?.bom_project_name || "your project"} - ${quote?.bom_shop_name}. Please review and submit your rates: ${getLink()}`;
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
    };

    // Header fill / border colors shared between the header band and the
    // "changed rate" emphasis, kept consistent with the PDF template below.
    const XL_HEADER_FILL = "FF1E293B";
    const XL_BORDER = "FFCBD5E1";
    const XL_AMBER = "FFB45309";
    const XL_RED = "FFDC2626";
    const XL_GREEN = "FF16A34A";
    const XL_STRIPE = "FFF8FAFC";

    const thinBorder = (color: string) => ({
        top: { style: "thin" as const, color: { argb: color } },
        left: { style: "thin" as const, color: { argb: color } },
        bottom: { style: "thin" as const, color: { argb: color } },
        right: { style: "thin" as const, color: { argb: color } },
    });

    const downloadExcel = async () => {
        const wb = new ExcelJS.Workbook();
        wb.creator = "BOQ App";
        wb.created = new Date();
        const ws = wb.addWorksheet("Quote", { pageSetup: { fitToPage: true, fitToWidth: 1, orientation: "portrait" } });

        ws.columns = [
            { width: 36 }, { width: 10 }, { width: 15 }, { width: 15 }, { width: 14 }, { width: 14 },
        ];

        ws.mergeCells("A1:F1");
        ws.getCell("A1").value = `Vendor Quote — ${quote?.bom_shop_name || ""}`;
        ws.getCell("A1").font = { bold: true, size: 14 };

        ws.mergeCells("A2:F2");
        ws.getCell("A2").value = `Project: ${quote?.bom_project_name || "-"}   |   BOM Version: ${quote?.bom_version_label || "-"}`;
        ws.getCell("A2").font = { size: 10, color: { argb: "FF64748B" } };

        ws.mergeCells("A3:F3");
        ws.getCell("A3").value = `Quote Ref: ${quote?.quote_number || "-"}   |   Date: ${quote?.created_at ? new Date(quote.created_at).toLocaleDateString() : "-"}   |   Status: ${quote?.status || "-"}`;
        ws.getCell("A3").font = { size: 10, color: { argb: "FF64748B" } };

        ws.addRow([]);

        const headerRow = ws.addRow(["Material", "Qty", "Original Rate", "Vendor Rate", "Difference", "Status"]);
        headerRow.height = 20;
        headerRow.eachCell((cell) => {
            cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: XL_HEADER_FILL } };
            cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
            cell.border = thinBorder("FF334155");
        });
        headerRow.getCell(1).alignment = { vertical: "middle", horizontal: "left" };

        items.forEach((it, idx) => {
            const originalRate = num(it.original_rate);
            const vendorRate = num(it.vendor_rate);
            const diff = vendorRate - originalRate;
            const row = ws.addRow([
                `${it.item_name}${it.unit ? ` (${it.unit})` : ""}`,
                num(it.quantity),
                originalRate,
                vendorRate,
                diff,
                it.rate_changed ? "Updated" : "No Change",
            ]);
            row.eachCell((cell, colNumber) => {
                cell.border = thinBorder(XL_BORDER);
                cell.alignment = { vertical: "middle", horizontal: colNumber === 1 ? "left" : "center" };
                if (colNumber >= 3 && colNumber <= 5) cell.numFmt = '"₹"#,##0.00';
                if (idx % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: XL_STRIPE } };
            });
            row.getCell(5).font = { color: { argb: diff > 0 ? XL_RED : diff < 0 ? XL_GREEN : "FF334155" } };
            if (it.rate_changed) row.getCell(6).font = { bold: true, color: { argb: XL_AMBER } };
        });

        const totalRow = ws.addRow(["Total", "", totals.original, totals.vendor, totals.vendor - totals.original, ""]);
        ws.mergeCells(`A${totalRow.number}:B${totalRow.number}`);
        totalRow.eachCell((cell, colNumber) => {
            cell.font = { bold: true };
            cell.border = thinBorder("FF1E293B");
            cell.alignment = { vertical: "middle", horizontal: colNumber === 1 ? "right" : "center" };
            if (colNumber >= 3 && colNumber <= 5) cell.numFmt = '"₹"#,##0.00';
        });

        ws.views = [{ state: "frozen", ySplit: headerRow.number }];

        const buf = await wb.xlsx.writeBuffer();
        const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${quote?.quote_number || "quote"}_${quote?.bom_shop_name || ""}.xlsx`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const downloadPdf = () => {
        const el = pdfRef.current;
        if (!el) return;
        setDownloading(true);
        const pdfOptions: any = {
            margin: [10, 8, 10, 8],
            filename: `${quote?.quote_number || "quote"}_${quote?.bom_shop_name || ""}.pdf`,
            image: { type: "jpeg", quality: 1.0 },
            html2canvas: {
                scale: 3,
                useCORS: true,
                backgroundColor: "#ffffff",
                scrollX: 0,
                scrollY: 0,
                windowWidth: el.scrollWidth,
                windowHeight: el.scrollHeight,
            },
            jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
            pagebreak: { mode: ["css", "legacy"] },
        };
        html2pdf()
            .set(pdfOptions)
            .from(el)
            .save()
            .then(() => setDownloading(false))
            .catch(() => setDownloading(false));
    };

    // Print-only template rendered off-screen and captured by html2pdf. Using
    // a purpose-built table with inline styles (rather than screenshotting the
    // on-screen shadcn <Table>) is what actually gives the exported PDF real
    // borders, a colored header band, and consistent alignment — the on-screen
    // table relies on Tailwind/theme CSS variables that html2canvas often
    // fails to rasterize faithfully.
    const bomPdfTable = (
        <div style={{ position: "absolute", left: "-9999px", top: "-9999px" }}>
            <div ref={pdfRef} style={{ width: "850px", background: "#ffffff", padding: "24px", fontFamily: "Arial, Helvetica, sans-serif", color: "#000000" }}>
                <div style={{ textAlign: "center", marginBottom: "18px", borderBottom: "2px solid #000000", paddingBottom: "12px" }}>
                    <div style={{ fontSize: "20px", fontWeight: 700, marginBottom: "4px" }}>{quote?.quote_number} — {quote?.bom_shop_name}</div>
                    <div style={{ fontSize: "11px", color: "#333333" }}>
                        {quote?.bom_project_name || "-"}{quote?.bom_version_label ? ` • ${quote.bom_version_label}` : ""} • {quote?.created_at ? new Date(quote.created_at).toLocaleDateString() : "-"} • Status: {quote?.status || "-"}
                    </div>
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                        <tr>
                            <th style={{ ...pdfThStyle, textAlign: "left", width: "34%" }}>Material</th>
                            <th style={{ ...pdfThStyle, textAlign: "center", width: "8%" }}>Qty</th>
                            <th style={{ ...pdfThStyle, textAlign: "center", width: "16%" }}>Original Rate</th>
                            <th style={{ ...pdfThStyle, textAlign: "center", width: "16%" }}>Vendor Rate</th>
                            <th style={{ ...pdfThStyle, textAlign: "center", width: "14%" }}>Difference</th>
                            <th style={{ ...pdfThStyle, textAlign: "center", width: "12%" }}>Status</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((it, idx) => {
                            const diff = num(it.vendor_rate) - num(it.original_rate);
                            return (
                                <tr key={it.id} style={{ background: it.rate_changed ? "#fffbeb" : idx % 2 === 0 ? "#ffffff" : "#f8fafc", pageBreakInside: "avoid", breakInside: "avoid" }}>
                                    <td style={{ ...pdfTdStyle, textAlign: "left", fontWeight: 600 }}>{it.item_name} <span style={{ fontWeight: 400, color: "#64748b" }}>({it.unit || "-"})</span></td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center" }}>{num(it.quantity)}</td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center" }}>{money(num(it.original_rate))}</td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: 700 }}>{money(num(it.vendor_rate))}</td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center", color: diff > 0 ? "#dc2626" : diff < 0 ? "#16a34a" : "#334155" }}>
                                        {diff === 0 ? "₹0" : `${diff > 0 ? "+" : ""}${money(diff)}`}
                                    </td>
                                    <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: it.rate_changed ? 700 : 400, color: it.rate_changed ? "#b45309" : "#334155" }}>
                                        {it.rate_changed ? "Updated" : "No Change"}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                    <tfoot>
                        <tr style={{ background: "#f1f5f9" }}>
                            <td style={{ ...pdfTdStyle, textAlign: "right", fontWeight: 700, borderTop: "2px solid #1e293b" }} colSpan={2}>Total</td>
                            <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: 700, borderTop: "2px solid #1e293b" }}>{money(totals.original)}</td>
                            <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: 700, borderTop: "2px solid #1e293b" }}>{money(totals.vendor)}</td>
                            <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: 700, borderTop: "2px solid #1e293b" }}>{money(totals.vendor - totals.original)}</td>
                            <td style={{ ...pdfTdStyle, borderTop: "2px solid #1e293b" }} />
                        </tr>
                    </tfoot>
                </table>
                {quote?.status === "Submitted" && (
                    <div style={{ marginTop: "10px", fontSize: "10px", color: "#555555" }}>
                        Submitted by {quote?.submitted_by || "-"} on {quote?.submitted_at ? new Date(quote.submitted_at).toLocaleString() : "-"}
                    </div>
                )}
                {history.length > 0 && (
                    <>
                        <div style={{ fontSize: "13px", fontWeight: 700, marginTop: "22px", marginBottom: "8px" }}>Rate Change History</div>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                            <thead>
                                <tr>
                                    <th style={{ ...pdfThStyle, textAlign: "left" }}>Material</th>
                                    <th style={{ ...pdfThStyle, textAlign: "center" }}>Old Rate</th>
                                    <th style={{ ...pdfThStyle, textAlign: "center" }}>New Rate</th>
                                    <th style={{ ...pdfThStyle, textAlign: "left" }}>Changed By</th>
                                    <th style={{ ...pdfThStyle, textAlign: "left" }}>When</th>
                                </tr>
                            </thead>
                            <tbody>
                                {history.map((h, idx) => (
                                    <tr key={h.id} style={{ background: idx % 2 === 0 ? "#ffffff" : "#f8fafc" }}>
                                        <td style={pdfTdStyle}>{h.material_name}</td>
                                        <td style={{ ...pdfTdStyle, textAlign: "center" }}>{money(num(h.old_rate))}</td>
                                        <td style={{ ...pdfTdStyle, textAlign: "center", fontWeight: 700 }}>{money(num(h.new_rate))}</td>
                                        <td style={pdfTdStyle}>{h.changed_by || "-"}</td>
                                        <td style={pdfTdStyle}>{new Date(h.created_at).toLocaleString()}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </>
                )}
            </div>
        </div>
    );

    if (loading) return <div className="py-10 text-center text-muted-foreground">Loading...</div>;
    if (!quote) return <div className="py-10 text-center text-muted-foreground">Quote not found.</div>;

    return (
        <div className="space-y-4">
            <div className="flex items-center justify-between">
                <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4 mr-1" /> Back to Quotes</Button>
                <div className="flex gap-2">
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setSubmitRatesOpen(true)}
                        className="border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                    >
                        <ShieldCheck className="h-3.5 w-3.5 mr-1" /> Submit Rates to Materials
                    </Button>
                    <Button variant="outline" size="sm" onClick={copyLink}><LinkIcon className="h-3.5 w-3.5 mr-1" /> Copy Link</Button>
                    <Button variant="outline" size="sm" onClick={sendWhatsApp}>Send via WhatsApp</Button>
                    <Button variant="outline" size="sm" onClick={downloadExcel}><Download className="h-3.5 w-3.5 mr-1" /> Excel</Button>
                    <Button variant="outline" size="sm" onClick={downloadPdf} disabled={downloading}>
                        {downloading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Download className="h-3.5 w-3.5 mr-1" />} PDF
                    </Button>
                </div>
            </div>

            <div>
                <Card className="tg-card">
                    <CardHeader>
                        <div className="flex items-center justify-between">
                            <div>
                                <CardTitle>{quote.quote_number} — {quote.bom_shop_name}</CardTitle>
                                <CardDescription>
                                    {quote.bom_project_name}{quote.bom_version_label ? ` • ${quote.bom_version_label}` : ""} • {new Date(quote.created_at).toLocaleDateString()}
                                </CardDescription>
                            </div>
                            <Badge variant={quote.status === "Submitted" ? "default" : "secondary"}>{quote.status}</Badge>
                        </div>
                        {quote.status === "Submitted" && (
                            <p className="text-xs text-muted-foreground pt-1">
                                Submitted by <span className="font-semibold">{quote.submitted_by}</span> on {quote.submitted_at ? new Date(quote.submitted_at).toLocaleString() : "-"}
                            </p>
                        )}
                    </CardHeader>
                    <CardContent>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Material</TableHead>
                                    <TableHead className="text-right">Qty</TableHead>
                                    <TableHead className="text-right">Original Rate</TableHead>
                                    <TableHead className="text-right">Vendor Rate</TableHead>
                                    <TableHead className="text-right">Difference</TableHead>
                                    <TableHead>Status</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {items.map((it) => {
                                    const diff = num(it.vendor_rate) - num(it.original_rate);
                                    return (
                                        <TableRow key={it.id} className={it.rate_changed ? "bg-amber-50" : ""}>
                                            <TableCell className="font-medium">{it.item_name} <span className="text-xs text-muted-foreground">({it.unit || "-"})</span></TableCell>
                                            <TableCell className="text-right">{num(it.quantity)}</TableCell>
                                            <TableCell className="text-right">{money(num(it.original_rate))}</TableCell>
                                            <TableCell className="text-right font-semibold">{money(num(it.vendor_rate))}</TableCell>
                                            <TableCell className={`text-right ${diff > 0 ? "text-red-600" : diff < 0 ? "text-green-600" : ""}`}>
                                                {diff === 0 ? "₹0" : `${diff > 0 ? "+" : ""}${money(diff)}`}
                                            </TableCell>
                                            <TableCell>{it.rate_changed ? <Badge variant="outline" className="text-amber-700 border-amber-400">Updated</Badge> : <Badge variant="outline">No Change</Badge>}</TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                        <div className="flex justify-end gap-6 pt-3 text-sm">
                            <span className="text-muted-foreground">Original Total: <span className="font-semibold text-foreground">{money(totals.original)}</span></span>
                            <span className="text-muted-foreground">Vendor Total: <span className="font-semibold text-foreground">{money(totals.vendor)}</span></span>
                        </div>
                    </CardContent>
                </Card>
            </div>

            <Card className="tg-card">
                <CardHeader>
                    <CardTitle className="text-base">Rate Change History</CardTitle>
                    <CardDescription>Every vendor rate edit, who made it, and when. Stays available after refresh.</CardDescription>
                </CardHeader>
                <CardContent>
                    {history.length === 0 ? (
                        <p className="text-sm text-muted-foreground py-4 text-center">No rate changes yet.</p>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Material</TableHead>
                                    <TableHead className="text-right">Old Rate</TableHead>
                                    <TableHead className="text-right">New Rate</TableHead>
                                    <TableHead>Changed By</TableHead>
                                    <TableHead>When</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {history.map((h) => (
                                    <TableRow key={h.id}>
                                        <TableCell>{h.material_name}</TableCell>
                                        <TableCell className="text-right">{money(num(h.old_rate))}</TableCell>
                                        <TableCell className="text-right font-semibold">{money(num(h.new_rate))}</TableCell>
                                        <TableCell>{h.changed_by || "-"}</TableCell>
                                        <TableCell>{new Date(h.created_at).toLocaleString()}</TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>
            {createPortal(bomPdfTable, document.body)}
            <QuoteMaterialSubmitDialog open={submitRatesOpen} onOpenChange={setSubmitRatesOpen} quoteIds={[quoteId]} />
        </div>
    );
}

// Small icon-only action button with a tooltip label — used in the quotes
// list so every row's action group renders as a single fixed-width row of
// icons instead of variable-width text buttons that wrap inconsistently
// between quote types (BOM vendor quotes have fewer actions than standard
// quotes, so full-text buttons made the two row styles visibly misaligned).
function ActionIconButton({ label, onClick, variant = "outline", destructive = false }: { label: string; onClick: () => void; variant?: "outline" | "ghost"; destructive?: boolean }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button variant="outline" size="icon" className="h-9 w-9 rounded-lg border-border/70 shadow-none" onClick={onClick} aria-label={label}>
                    {label === "View" && <Eye className="h-3.5 w-3.5" />}
                    {label === "Copy Link" && <LinkIcon className="h-3.5 w-3.5 text-blue-700" />}
                    {label === "Send" && <Send className="h-3.5 w-3.5" />}
                    {label === "Compare" && <BarChart3 className="h-3.5 w-3.5 text-violet-600" />}
                    {label === "Clone" && <Copy className="h-3.5 w-3.5" />}
                    {label === "Edit" && <Pencil className="h-3.5 w-3.5" />}
                    {label === "Submit Rates to Materials" && <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />}
                    {label === "Delete" && <Trash2 className={`h-3.5 w-3.5 ${destructive ? "text-destructive" : ""}`} />}
                </Button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

// Send button is only HIDDEN (dialog, API and code untouched). Set to true to show it again.
const SHOW_SEND_BUTTON = false;

// Dropdown with a search box, used for the project / category tags.
function TagPicker({ label, value, options, fallbackLabel, onChange }: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    fallbackLabel?: string;
    onChange: (value: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const selected = value ? (options.find((o) => o.value === value)?.label || fallbackLabel || value) : "";
    const pick = (v: string) => {
        setOpen(false);
        if (v !== value) onChange(v);
    };
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button variant="outline" role="combobox" aria-label={`Select ${label}`} title={selected} className={`h-9 max-w-[140px] rounded-lg px-3 text-xs font-normal shadow-none ${selected ? "border-border" : "border-dashed text-muted-foreground"}`}>
                    <span className="truncate">{selected || `+ ${label[0].toUpperCase()}${label.slice(1)}`}</span>
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[260px] p-0" align="start">
                <Command>
                    <CommandInput placeholder={`Search ${label}...`} />
                    <CommandList>
                        <CommandEmpty>No {label} found.</CommandEmpty>
                        <CommandGroup>
                            {value && <CommandItem value="clear selection" onSelect={() => pick("")}><X className="mr-2 h-4 w-4" /> Clear selection</CommandItem>}
                            {options.map((o) => (
                                <CommandItem key={o.value} value={`${o.label} ${o.value}`} onSelect={() => pick(o.value)}>
                                    <Check className={`mr-2 h-4 w-4 ${o.value === value ? "opacity-100" : "opacity-0"}`} />
                                    <span className="flex-1 truncate">{o.label}</span>
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}

export function QuotesTab() {
    const { toast } = useToast();
    const [quotes, setQuotes] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [createOpen, setCreateOpen] = useState(false);
    const [projectQuoteOpen, setProjectQuoteOpen] = useState(false);
    const [sendTarget, setSendTarget] = useState<any>(null);
    const [comparisonId, setComparisonId] = useState<string | null>(null);
    const [bomDetailId, setBomDetailId] = useState<string | null>(null);
    const [editQuoteId, setEditQuoteId] = useState<string | null>(null);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [bulkDeleting, setBulkDeleting] = useState(false);
    const [submitQuoteIds, setSubmitQuoteIds] = useState<string[] | null>(null);

    // List filters (search / status / type / project)
    const [searchText, setSearchText] = useState("");
    const [statusFilter, setStatusFilter] = useState("all");
    const [typeFilter, setTypeFilter] = useState("all");
    const [projectFilter, setProjectFilter] = useState("all");
    const [projectPickerOpen, setProjectPickerOpen] = useState(false);
    const [allProjects, setAllProjects] = useState<{ id: string; name: string }[]>([]);
    // If the page header provides <div id="quotes-header-actions" />, the action buttons render
    // there (same line as the page heading); otherwise they stay in their own row as before.
    const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
    useEffect(() => { setActionsHost(document.getElementById("quotes-header-actions")); }, []);

    // Bumped on every load() call so a slow/late-arriving response from an
    // earlier call can never clobber the result of a newer one (race guard).
    const loadSeq = useRef(0);

    const load = async (retry = true) => {
        const seq = ++loadSeq.current;
        setLoading(true);
        try {
            const res = await apiFetch("/api/fb/quotes");
            const contentType = res.headers.get("content-type") || "";
            if (!res.ok || !contentType.toLowerCase().includes("application/json")) {
                const bodyPreview = (await res.text()).slice(0, 200);
                throw new Error(`Failed to load quotes (HTTP ${res.status}): ${bodyPreview}`);
            }
            const d = await res.json();
            if (seq !== loadSeq.current) return; // a newer load() has already superseded this one
            const list = d.quotes || [];
            setQuotes(list);
            const validIds = new Set(list.map((q: any) => q.id));
            setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => validIds.has(id))));
        } catch (err) {
            console.error("[QuotesTab] load failed:", err);
            if (seq !== loadSeq.current) return;
            if (retry) {
                // One quiet retry covers transient hiccups (e.g. a deploy/restart
                // landing right between the create and the refresh).
                setTimeout(() => load(false), 800);
                return;
            }
            toast({ title: "Couldn't load quotes", description: "Please refresh the page.", variant: "destructive" });
        } finally {
            if (seq === loadSeq.current) setLoading(false);
        }
    };

    useEffect(() => { load(); }, []);

    useEffect(() => {
        apiFetch("/api/fb/projects").then((r) => r.json()).then((d) => setAllProjects((d.projects || []).map((p: any) => ({ id: String(p.id), name: p.name })))).catch(() => { });
    }, []);

    const [categories, setCategories] = useState<string[]>([]);
    // Saves of one quote are queued, so a quick second choice can't be overtaken by the first.
    const tagSaves = useRef<Record<string, Promise<void>>>({});

    useEffect(() => {
        apiFetch("/api/categories").then((r) => r.json()).then((d) => setCategories(d.categories || [])).catch(() => { });
    }, []);

    const tagValues = (q: any) => ({
        projectId: String(q.tag_project_id ?? q.bom_project_id ?? ""),
        category: String(q.tag_category ?? ""),
    });

    // Saves as soon as a value is picked.
    const saveTags = (q: any, change: Partial<ReturnType<typeof tagValues>>) => {
        const { projectId, category } = { ...tagValues(q), ...change };
        const projectName = allProjects.find((p) => p.id === projectId)?.name
            || (projectId === String(q.tag_project_id) ? q.tag_project_name : q.bom_project_name) || null;
        // Empty string (not null) keeps a cleared choice from falling back to the BOM value on screen.
        setQuotes((prev) => prev.map((x) => x.id === q.id
            ? { ...x, tag_project_id: projectId, tag_project_name: projectId ? projectName : null, tag_category: category }
            : x));
        tagSaves.current[q.id] = (tagSaves.current[q.id] || Promise.resolve()).then(async () => {
            try {
                const res = await apiFetch(`/api/fb/quotes/${q.id}/tags`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ projectId, projectName: projectId ? projectName : null, category }),
                });
                if (!res.ok) throw new Error();
                toast({ title: "Saved" });
            } catch {
                toast({ title: "Error", description: "Failed to save. Reloading the list.", variant: "destructive" });
                load();
            }
        });
    };

    // Project ids a quote belongs to: BOM vendor quotes -> bom_project_id, comparison quotes -> project_ids.
    const quoteProjectIds = (q: any): string[] => {
        const ids: string[] = [];
        if (q.bom_project_id) ids.push(String(q.bom_project_id));
        let pj = q.project_ids;
        if (typeof pj === "string") { try { pj = JSON.parse(pj); } catch { pj = []; } }
        if (Array.isArray(pj)) pj.forEach((x: any) => ids.push(String(x)));
        if (q.tag_project_id && !ids.includes(String(q.tag_project_id))) ids.push(String(q.tag_project_id));
        return ids;
    };

    // Only offer projects that actually have at least one quote, plus a count.
    const projectOptions = (() => {
        const counts = new Map<string, number>();
        quotes.forEach((q) => quoteProjectIds(q).forEach((id) => counts.set(id, (counts.get(id) || 0) + 1)));
        return Array.from(counts.entries()).map(([id, count]) => {
            const name = allProjects.find((p) => p.id === id)?.name
                || quotes.find((q) => String(q.bom_project_id) === id)?.bom_project_name
                || quotes.find((q) => String(q.tag_project_id) === id)?.tag_project_name
                || "Unknown project";
            return { id, name, count };
        }).sort((a, b) => a.name.localeCompare(b.name));
    })();

    const statusOptions = Array.from(new Set(quotes.map((q) => q.status).filter(Boolean))) as string[];

    const filteredQuotes = quotes.filter((q) => {
        if (statusFilter !== "all" && q.status !== statusFilter) return false;
        if (typeFilter !== "all" && (q.quote_kind || "standard") !== typeFilter) return false;
        if (projectFilter !== "all" && !quoteProjectIds(q).includes(projectFilter)) return false;
        const t = searchText.trim().toLowerCase();
        if (t) {
            const hay = `${q.quote_number || ""} ${q.title || ""} ${q.bom_shop_name || ""} ${q.bom_project_name || ""} ${q.tag_project_name || ""} ${q.tag_category || ""}`.toLowerCase();
            if (!hay.includes(t)) return false;
        }
        return true;
    });
    const filtersActive = !!searchText.trim() || statusFilter !== "all" || typeFilter !== "all" || projectFilter !== "all";
    const clearFilters = () => { setSearchText(""); setStatusFilter("all"); setTypeFilter("all"); setProjectFilter("all"); };

    const remove = async (id: string) => {
        if (!confirm("Delete this quote?")) return;
        await apiFetch(`/api/fb/quotes/${id}`, { method: "DELETE" });
        load();
    };

    const toggleSelect = (id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    // Select-all applies to the rows currently visible (after filters).
    const allSelected = filteredQuotes.length > 0 && filteredQuotes.every((q) => selectedIds.has(q.id));
    const someSelected = quotes.some((q) => selectedIds.has(q.id));

    const toggleSelectAll = () => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (allSelected) filteredQuotes.forEach((q) => next.delete(q.id));
            else filteredQuotes.forEach((q) => next.add(q.id));
            return next;
        });
    };

    const bulkRemove = async () => {
        if (selectedIds.size === 0) return;
        if (!confirm(`Delete ${selectedIds.size} selected quote(s)? This cannot be undone.`)) return;
        setBulkDeleting(true);
        try {
            const ids = Array.from(selectedIds);
            const results = await Promise.allSettled(
                ids.map((id) => apiFetch(`/api/fb/quotes/${id}`, { method: "DELETE" }))
            );
            const failed = results.filter((r) => r.status === "rejected" || (r.status === "fulfilled" && !r.value.ok)).length;
            if (failed > 0) {
                toast({ title: "Some quotes couldn't be deleted", description: `${ids.length - failed} of ${ids.length} deleted.`, variant: "destructive" });
            } else {
                toast({ title: "Quotes deleted", description: `${ids.length} quote(s) deleted.` });
            }
            setSelectedIds(new Set());
            load();
        } finally {
            setBulkDeleting(false);
        }
    };

    const cloneQuote = async (id: string) => {
        if (!window.confirm("Clone this quote with all its items?")) return;
        try {
            const res = await apiFetch(`/api/fb/quotes/${id}/clone`, { method: "POST" });
            if (!res.ok) throw new Error();
            const { quote } = await res.json();
            toast({ title: "Quote cloned", description: `${quote.quote_number} - ${quote.title}` });
            load();
        } catch {
            toast({ title: "Error", description: "Failed to clone quote", variant: "destructive" });
        }
    };

    const copyLink = async (id: string) => {
        try {
            const linkRequest = apiFetch(`/api/fb/quotes/${id}/open-link`, { method: "POST" }).then(async (res) => {
                if (!res.ok) throw new Error();
                const { token } = await res.json();
                return `${window.location.origin}/q/open/${token}`;
            });

            // Safari only allows copying straight from the click, so start the copy now
            // and hand it the link when the server replies.
            let copied = false;
            try {
                await navigator.clipboard.write([
                    new ClipboardItem({ "text/plain": linkRequest.then((l) => new Blob([l], { type: "text/plain" })) }),
                ]);
                copied = true;
            } catch {
                // Not supported or blocked: try the older ways below.
            }

            const link = await linkRequest;
            if (!copied) {
                // navigator.clipboard requires HTTPS; fall back to execCommand for HTTP
                try {
                    await navigator.clipboard.writeText(link);
                    copied = true;
                } catch {
                    const ta = document.createElement("textarea");
                    ta.value = link;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    copied = document.execCommand("copy");
                    document.body.removeChild(ta);
                }
            }
            if (copied) {
                toast({ title: "Link copied", description: "Share it with any vendor — they'll enter their shop name and submit rates." });
            } else {
                window.prompt("Copy this link:", link);
            }
            load();
        } catch {
            toast({ title: "Error", description: "Failed to create/copy link", variant: "destructive" });
        }
    };

    if (comparisonId) {
        return <QuoteComparisonView quoteId={comparisonId} onBack={() => setComparisonId(null)} />;
    }

    if (bomDetailId) {
        return <BomVendorQuoteDetail quoteId={bomDetailId} onBack={() => setBomDetailId(null)} />;
    }

    return (
        <div className="space-y-4">
            {(() => {
                const actionButtons = (
                    <div className="flex items-center justify-end gap-2">
                        {someSelected && (
                            <>
                                <Button
                                    variant="outline"
                                    onClick={() => setSubmitQuoteIds(Array.from(selectedIds))}
                                    className="border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                                >
                                    <ShieldCheck className="h-4 w-4 mr-1" />
                                    Submit Rates to Materials ({selectedIds.size})
                                </Button>
                                <Button variant="destructive" onClick={bulkRemove} disabled={bulkDeleting}>
                                    {bulkDeleting ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Trash2 className="h-4 w-4 mr-1" />}
                                    Delete Selected ({selectedIds.size})
                                </Button>
                            </>
                        )}
                        <Button variant="outline" onClick={() => setProjectQuoteOpen(true)}>
                            Project comparison
                        </Button>
                        <Button className="bg-blue-700 text-white hover:bg-blue-800" onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4 mr-1" /> New quote</Button>
                    </div>
                );
                return actionsHost ? createPortal(actionButtons, actionsHost) : actionButtons;
            })()}

            <Card className="tg-card overflow-hidden">
                <div className="flex flex-wrap items-center gap-2 border-b p-3">
                    <Checkbox
                        checked={allSelected ? true : someSelected ? "indeterminate" : false}
                        onCheckedChange={toggleSelectAll}
                        aria-label="Select all quotes"
                        title="Select all"
                        className="mx-2"
                    />
                    <div className="relative min-w-[200px] flex-1">
                        <Input className="h-10" placeholder="Search quote #, title, shop…" value={searchText} onChange={(e) => setSearchText(e.target.value)} />
                    </div>
                    <Popover open={projectPickerOpen} onOpenChange={setProjectPickerOpen}>
                            <PopoverTrigger asChild>
                                <Button variant="outline" role="combobox" className="h-10 w-[150px] justify-between text-sm font-normal">
                                    <span className="truncate">
                                        {projectFilter === "all" ? "All projects" : (projectOptions.find((p) => p.id === projectFilter)?.name || "Project")}
                                    </span>
                                    <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-[280px] p-0" align="start">
                                <Command>
                                    <CommandInput placeholder="Search projects..." />
                                    <CommandList>
                                        <CommandEmpty>No project found.</CommandEmpty>
                                        <CommandGroup>
                                            <CommandItem value="all projects" onSelect={() => { setProjectFilter("all"); setProjectPickerOpen(false); }}>
                                                <Check className={`mr-2 h-4 w-4 ${projectFilter === "all" ? "opacity-100" : "opacity-0"}`} />
                                                <span className="flex-1">All projects</span>
                                            </CommandItem>
                                            {projectOptions.map((p) => (
                                                <CommandItem key={p.id} value={`${p.name} ${p.id}`} onSelect={() => { setProjectFilter(p.id); setProjectPickerOpen(false); }}>
                                                    <Check className={`mr-2 h-4 w-4 ${projectFilter === p.id ? "opacity-100" : "opacity-0"}`} />
                                                    <span className="flex-1 truncate">{p.name}</span>
                                                    <Badge variant="secondary" className="text-[10px] ml-2">{p.count}</Badge>
                                                </CommandItem>
                                            ))}
                                        </CommandGroup>
                                    </CommandList>
                                </Command>
                            </PopoverContent>
                        </Popover>

                        <Select value={typeFilter} onValueChange={setTypeFilter}>
                            <SelectTrigger className="h-10 w-[120px]"><SelectValue placeholder="Type" /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="all">All types</SelectItem>
                                <SelectItem value="standard">Standard</SelectItem>
                                <SelectItem value="bom_vendor">Vendor Quote (BOM)</SelectItem>
                                <SelectItem value="project_comparison">Project Comparison</SelectItem>
                            </SelectContent>
                        </Select>

                        <Select value={statusFilter} onValueChange={setStatusFilter}>
                            <SelectTrigger className="h-10 w-[130px]"><SelectValue placeholder="Status" /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="all">All statuses</SelectItem>
                                {statusOptions.map((st) => <SelectItem key={st} value={st}>{st}</SelectItem>)}
                            </SelectContent>
                        </Select>

                        {filtersActive && (
                        <Button variant="ghost" size="sm" onClick={clearFilters}><X className="h-4 w-4 mr-1" /> Clear</Button>
                    )}
                </div>
                <div className="max-h-[65vh] overflow-y-auto">
                    {loading || filteredQuotes.length === 0 ? (
                        <p className="py-8 text-center text-sm text-muted-foreground">
                            {loading ? "Loading..." : quotes.length === 0 ? "No quotes yet." : "No quotes match the selected filters."}
                        </p>
                    ) : (
                        filteredQuotes.map((q, index) => (
                            <div
                                key={q.id}
                                className={`flex flex-wrap items-center gap-3 border-b border-l-4 px-4 py-2.5 last:border-b-0 hover:bg-muted/40 ${["border-l-blue-700", "border-l-teal-700", "border-l-orange-700"][index % 3]}`}
                            >
                                <Checkbox
                                    checked={selectedIds.has(q.id)}
                                    onCheckedChange={() => toggleSelect(q.id)}
                                    aria-label={`Select quote ${q.quote_number}`}
                                />
                                <div className="min-w-[180px] flex-1">
                                    <p className="text-sm font-semibold leading-snug">{q.title}</p>
                                    <p className="text-xs text-muted-foreground">
                                        {q.item_count ?? "-"} items · {q.quote_kind === "project_comparison" ? "Project Comparison" : q.quote_kind === "bom_vendor" ? "Vendor Quote (BOM)" : "Standard"} · {q.quote_kind === "bom_vendor" ? (q.bom_shop_name || "-") : `${q.submitted_count || 0} submitted of ${q.recipient_count || 0} sent`}
                                    </p>
                                </div>
                                <TagPicker
                                    label="project"
                                    value={tagValues(q).projectId}
                                    fallbackLabel={q.tag_project_name || q.bom_project_name}
                                    options={allProjects.map((p) => ({ value: p.id, label: p.name }))}
                                    onChange={(v) => saveTags(q, { projectId: v })}
                                />
                                <TagPicker
                                    label="category"
                                    value={tagValues(q).category}
                                    options={categories.map((c) => ({ value: c, label: c }))}
                                    onChange={(v) => saveTags(q, { category: v })}
                                />
                                <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${q.status === "Draft" ? "bg-amber-100 text-amber-800" : q.status === "Submitted" ? "bg-emerald-100 text-emerald-800" : "bg-blue-100 text-blue-800"}`}>{q.status}</span>
                                {q.quote_kind === "bom_vendor" ? (
                                                <div className="flex items-center justify-end gap-1.5">
                                                    <ActionIconButton label="View" onClick={() => setBomDetailId(q.id)} />
                                                    <ActionIconButton label="Submit Rates to Materials" onClick={() => setSubmitQuoteIds([q.id])} />
                                                    <ActionIconButton label="Copy Link" onClick={() => {
                                                        const link = `${window.location.origin}/quote/bom/${q.open_token}`;
                                                        navigator.clipboard?.writeText(link);
                                                        toast({ title: "Link copied", description: link });
                                                    }} />
                                                    <ActionIconButton label="Clone" onClick={() => cloneQuote(q.id)} />
                                                    <ActionIconButton label="Delete" variant="ghost" destructive onClick={() => remove(q.id)} />
                                                </div>
                                            ) : (
                                                <div className="flex items-center justify-end gap-1.5">
                                                    {SHOW_SEND_BUTTON && <ActionIconButton label="Send" onClick={() => setSendTarget(q)} />}
                                                    <ActionIconButton label="Copy Link" onClick={() => copyLink(q.id)} />
                                                    <ActionIconButton label="Compare" onClick={() => setComparisonId(q.id)} />
                                                    <ActionIconButton label="Submit Rates to Materials" onClick={() => setSubmitQuoteIds([q.id])} />
                                                    <ActionIconButton label="Edit" onClick={() => setEditQuoteId(q.id)} />
                                                    <ActionIconButton label="Clone" onClick={() => cloneQuote(q.id)} />
                                                    <ActionIconButton label="Delete" variant="ghost" destructive onClick={() => remove(q.id)} />
                                                </div>
                                            )}
                            </div>
                        ))
                    )}
                </div>
            </Card>

            <CreateQuoteDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={load} />
            <ProjectComparisonQuoteDialog open={projectQuoteOpen} onOpenChange={setProjectQuoteOpen} onCreated={load} />
            <EditQuoteDialog quoteId={editQuoteId || ""} onOpenChange={() => setEditQuoteId(null)} onSaved={load} />
            {sendTarget && <SendQuoteDialog quote={sendTarget} open={!!sendTarget} onOpenChange={(o) => !o && setSendTarget(null)} onSent={load} />}
            <QuoteMaterialSubmitDialog
                open={!!submitQuoteIds && submitQuoteIds.length > 0}
                onOpenChange={(o) => { if (!o) setSubmitQuoteIds(null); }}
                quoteIds={submitQuoteIds || []}
            />
        </div>
    );
}