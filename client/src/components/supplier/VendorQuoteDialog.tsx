import { useState, useEffect } from "react";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, Trash2, Search as SearchIcon, Upload, Loader2, Maximize2, Minimize2, Package, ChevronDown, Check, Download } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { downloadQuoteItemTemplate } from "@/lib/quoteItemTemplate";
import { changeType, rupees, STATUS_LABEL, vqApi } from "@/lib/vendorQuotes";

function emptyItem(): any {
    return { itemName: "", description: "", uom: "", quantity: 1, spec: "", rate: "" };
}

const fromSaved = (i: any) => ({
    ...i,
    materialId: i.material_id || undefined,
    itemName: i.name,
    uom: i.unit || "",
    spec: i.technicalspecification || "",
    quantity: i.quantity === null ? 1 : Number(i.quantity),
    currentRate: i.current_rate === null ? null : Number(i.current_rate),
    rate: i.proposed_rate === null ? "" : String(Number(i.proposed_rate)),
});

/** Same look as the admin material picker, but lists only this shop's materials and templates. */
function OwnMaterialPicker({ open, onOpenChange, materials, onPick }: { open: boolean; onOpenChange: (o: boolean) => void; materials: any[]; onPick: (m: any) => void }) {
    const [q, setQ] = useState("");
    const [template, setTemplate] = useState("all");
    const [showTemplates, setShowTemplates] = useState(false);
    const [templateQ, setTemplateQ] = useState("");
    useEffect(() => { if (!open) { setQ(""); setTemplate("all"); setShowTemplates(false); setTemplateQ(""); } }, [open]);
    const templates = Array.from(new Set(materials.map((m) => m.template_name).filter(Boolean))).sort() as string[];
    const results = materials.filter((m) =>
        (template === "all" || m.template_name === template) &&
        `${m.name} ${m.code || ""} ${m.category || ""} ${m.brandname || ""}`.toLowerCase().includes(q.toLowerCase()));
    const templateMatches = templates.filter((t) => t.toLowerCase().includes(templateQ.trim().toLowerCase()));
    const chooseTemplate = (t: string) => { setTemplate(t); setShowTemplates(false); setTemplateQ(""); };
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[600px] max-h-[80vh] flex flex-col">
                <DialogHeader>
                    <DialogTitle>Pick from My Materials</DialogTitle>
                </DialogHeader>
                <div className="relative">
                    <SearchIcon className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search materials by name, code, category..." autoFocus />
                </div>
                {templates.length > 0 && (
                    <Button type="button" variant="outline" className="w-full shrink-0 justify-between gap-2 font-normal"
                        aria-expanded={showTemplates} onClick={() => setShowTemplates((v) => !v)}>
                        <span className="truncate">{template === "all" ? "All my templates" : template}</span>
                        <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                )}
                {/* Shown in place of the material list, so it has its own search and scrolls inside the dialog. */}
                {showTemplates && (
                    <div className="flex flex-col min-h-0 flex-1 border rounded-md">
                        <div className="relative border-b p-2">
                            <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                            <Input className="pl-8" value={templateQ} onChange={(e) => setTemplateQ(e.target.value)} placeholder="Search templates..." autoFocus />
                        </div>
                        <div className="h-[320px] min-h-0 shrink overflow-y-auto p-1">
                            {["all", ...templateMatches].map((t) => (
                                <button type="button" key={t} onClick={() => chooseTemplate(t)}
                                    className={`flex w-full items-start gap-2 rounded px-2 py-2 text-left text-sm hover:bg-muted ${t === template ? "bg-muted font-medium" : ""}`}>
                                    <Check className={`h-4 w-4 mt-0.5 shrink-0 ${t === template ? "" : "invisible"}`} />
                                    <span>{t === "all" ? "All my templates" : t}</span>
                                </button>
                            ))}
                            {templateMatches.length === 0 && <p className="text-sm text-muted-foreground text-center py-4">No templates found.</p>}
                        </div>
                    </div>
                )}
                <div className={`overflow-y-auto flex-1 space-y-1 min-h-[200px] ${showTemplates ? "hidden" : ""}`}>
                    {results.length === 0 ? (
                        <p className="text-sm text-muted-foreground text-center py-8">No materials found.</p>
                    ) : results.map((m) => (
                        <div key={m.id} onClick={() => { onPick(m); onOpenChange(false); }}
                            className="flex items-center gap-2 border rounded-md p-2 cursor-pointer hover:bg-muted/50">
                            <Package className="h-4 w-4 text-muted-foreground shrink-0" />
                            <div>
                                <p className="text-sm font-medium">{m.name}</p>
                                <p className="text-xs text-muted-foreground">
                                    {[m.category || "—", m.brandname, m.unit, m.rate ? rupees(m.rate) : null].filter(Boolean).join(" · ")}
                                </p>
                            </div>
                        </div>
                    ))}
                </div>
            </DialogContent>
        </Dialog>
    );
}

/** Vendor copy of the admin "New Quote" dialog, limited to the vendor's own shop, with a Rate column. */
export function VendorQuoteDialog({ open, onOpenChange, onCreated, quote }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void; quote: any | null }) {
    const { toast } = useToast();
    const [title, setTitle] = useState("");
    const [description, setDescription] = useState("");
    const [validUntil, setValidUntil] = useState("");
    const [items, setItems] = useState<any[]>([emptyItem()]);
    const [saving, setSaving] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerForRow, setPickerForRow] = useState<number | null>(null);
    const [shops, setShops] = useState<any[]>([]);
    const [shopId, setShopId] = useState("");
    const [materials, setMaterials] = useState<any[]>([]);
    const readOnly = !!quote && quote.status !== "draft";
    const [expanded, setExpanded] = useState(false); // full-screen toggle for the dialog

    // Excel/CSV Import — column mapping dialog state (mirrors the "Import and Map"
    // flow used in Create Sketch Plan, so any column layout can be mapped instead of
    // requiring exact header names like "Item Name"/"UOM"/"Quantity").
    const [importDialogOpen, setImportDialogOpen] = useState(false);
    const [importFileName, setImportFileName] = useState<string | null>(null);
    const [importHeaders, setImportHeaders] = useState<string[]>([]);
    const [importRows, setImportRows] = useState<any[][]>([]);
    const [importMappings, setImportMappings] = useState<Record<string, number>>({
        itemName: -1, description: -1, spec: -1, uom: -1, quantity: -1, rate: -1,
    });
    const [isParsingImport, setIsParsingImport] = useState(false);

    const showError = (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" });

    useEffect(() => {
        if (open) {
            setExpanded(false);
            setTitle(quote?.title || "");
            setDescription(quote?.notes || "");
            setValidUntil(quote?.valid_until || "");
            setItems(quote?.items?.length ? quote.items.map(fromSaved) : [emptyItem()]);
            setShopId(quote?.shop_id || "");
            setImportDialogOpen(false);
            setImportFileName(null);
            setImportHeaders([]);
            setImportRows([]);
            vqApi("/api/vendor-quotes/shops")
                .then((r) => {
                    setShops(r.shops);
                    setShopId((id) => id || r.shops[0]?.id || "");
                })
                .catch(showError);
        }
    }, [open]);

    useEffect(() => {
        if (!open || !shopId) return;
        vqApi(`/api/vendor-quotes/catalog?shopId=${shopId}`).then((r) => setMaterials(r.materials)).catch(showError);
    }, [open, shopId]);

    const setItem = (idx: number, patch: any) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
    const addItem = () => setItems((prev) => [...prev, emptyItem()]);
    const removeItem = (idx: number) => setItems((prev) => prev.filter((_, i) => i !== idx));

    const openPickerForRow = (idx: number) => {
        setPickerForRow(idx);
        setPickerOpen(true);
    };

    const onMaterialPicked = (m: any) => {
        if (pickerForRow === null) return;
        if (items.some((it, i) => i !== pickerForRow && it.materialId === m.id)) {
            showError(new Error(`"${m.name}" is already in this quote.`));
            return;
        }
        setItem(pickerForRow, {
            materialId: m.id, itemName: m.name, uom: m.unit || "", spec: m.technicalspecification || "",
            currentRate: m.rate === null ? null : Number(m.rate), rate: m.rate === null ? "" : String(Number(m.rate)),
        });
    };

    const performQuoteSmartMapping = (headers: string[]): Record<string, number> => {
        const mappings: Record<string, number> = { itemName: -1, description: -1, spec: -1, uom: -1, quantity: -1, rate: -1 };
        headers.forEach((header, idx) => {
            const h = header.toLowerCase().trim();
            if (h.includes("rate") || h.includes("price")) {
                if (mappings.rate === -1) mappings.rate = idx;
            } else if (h.includes("spec")) {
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
            ...emptyItem(),
            rate: getMapped(row, "rate").replace(/[^0-9.]/g, ""),
            itemName: getMapped(row, "itemName"),
            description: getMapped(row, "description"),
            spec: getMapped(row, "spec"),
            uom: getMapped(row, "uom"),
            quantity: Number(getMapped(row, "quantity")) || 1,
        })).filter((it) => it.itemName).map((it) => {
            // A row that names one of the shop's own materials is a rate update, not a new item.
            const own = materials.find((m) => m.name.trim().toLowerCase() === it.itemName.toLowerCase());
            if (!own) return it;
            const current = own.rate === null ? null : Number(own.rate);
            return {
                ...it, materialId: own.id, itemName: own.name, uom: own.unit || "",
                spec: own.technicalspecification || "", currentRate: current,
                rate: it.rate || (current === null ? "" : String(current)),
            };
        });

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

    const create = async (submit: boolean) => {
        if (!title.trim() || items.some((i) => !i.itemName.trim())) {
            toast({ title: "Missing info", description: "Title and every item name are required.", variant: "destructive" });
            return;
        }
        setSaving(true);
        try {
            await vqApi(quote ? `/api/vendor-quotes/${quote.id}` : "/api/vendor-quotes", quote ? "PUT" : "POST", {
                shopId, title, notes: description, validUntil: validUntil || null, submit,
                items: items.map((it) => ({
                    ...it, type: it.materialId ? "existing" : "new", name: it.itemName, unit: it.uom,
                    technicalspecification: it.spec, proposedRate: it.rate,
                })),
            });
            toast({ title: submit ? "Quote submitted for approval" : quote ? "Quote saved" : "Quote created" });
            onOpenChange(false);
            onCreated();
        } catch (err: any) {
            showError(err);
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
                    <DialogHeader className="pr-10 pb-3 border-b flex-row items-center justify-between space-y-0">
                        <DialogTitle>{readOnly ? quote.quote_number : quote ? "Edit Quote" : "New Quote"}</DialogTitle>
                        <Button type="button" variant="outline" size="sm" onClick={() => setExpanded((v) => !v)} title={expanded ? "Shrink" : "Full screen"}>
                            {expanded ? <><Minimize2 className="h-3.5 w-3.5 mr-1" /> Shrink</> : <><Maximize2 className="h-3.5 w-3.5 mr-1" /> Expand</>}
                        </Button>
                    </DialogHeader>
                    <div className={expanded ? "space-y-4 py-2 flex-1 overflow-y-auto pr-2" : "space-y-4 py-2"}>
                        {shops.length > 1 && (
                            <div className="space-y-1.5">
                                <Label>Shop</Label>
                                <Select value={shopId} onValueChange={setShopId} disabled={readOnly || items.some((i) => i.materialId)}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {shops.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}
                        <fieldset disabled={readOnly} className="space-y-4 min-w-0">
                            <div className="rounded-lg border p-4 space-y-4">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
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
                                    <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional notes for the approver" />
                                </div>
                            </div>

                            <div className="rounded-lg border p-4 space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <Label className="text-sm font-semibold">Items — pick from your materials or type a new item</Label>
                                    <div>
                                        <Button type="button" variant="outline" size="sm" className="mr-2" onClick={() => downloadQuoteItemTemplate({ includeRate: true }).catch(() => toast({ title: "Error", description: "Could not create the template.", variant: "destructive" }))}>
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
                                                <TableHead className="w-[120px]">Rate</TableHead>
                                                <TableHead className="w-10" />
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {items.map((it, idx) => (
                                                <TableRow key={idx} className="[&>td]:align-top">
                                                    <TableCell className="min-w-[240px]">
                                                        <div className="flex items-center gap-1">
                                                            <Input value={it.itemName} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { itemName: e.target.value })} placeholder="Item name" />
                                                            <Button type="button" variant="outline" size="icon" className="shrink-0" title="Pick from my materials" onClick={() => openPickerForRow(idx)}>
                                                                <SearchIcon className="h-3.5 w-3.5" />
                                                            </Button>
                                                        </div>
                                                        {it.itemName && (
                                                            <div className="mt-1 flex flex-wrap items-center gap-1">
                                                                <Badge variant="outline" className={`text-[10px] ${changeType(it.materialId ? "existing" : "new", it.currentRate, it.rate).className}`}>
                                                                    {changeType(it.materialId ? "existing" : "new", it.currentRate, it.rate).label}
                                                                </Badge>
                                                                {it.materialId && <span className="text-[10px] text-muted-foreground">Current {rupees(it.currentRate)}</span>}
                                                                {readOnly && <span className="text-[10px] font-medium">{STATUS_LABEL[it.decision]}{it.reject_reason ? `: ${it.reject_reason}` : ""}</span>}
                                                            </div>
                                                        )}
                                                    </TableCell>
                                                    <TableCell className="min-w-[220px]"><Input value={it.spec} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { spec: e.target.value })} placeholder="Specification" /></TableCell>
                                                    <TableCell className="w-[90px]"><Input className="px-2" value={it.uom} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { uom: e.target.value })} placeholder="e.g. Kg" /></TableCell>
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
                                                    <TableCell className="w-[120px]">
                                                        <Input className="px-2" type="number" min="0" step="0.01" aria-label="Rate" placeholder="Rate"
                                                            onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                            value={it.rate} onChange={(e) => setItem(idx, { rate: e.target.value })} />
                                                    </TableCell>
                                                    <TableCell>
                                                        {items.length > 1 && !readOnly && (
                                                            <Button variant="ghost" size="icon" onClick={() => removeItem(idx)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                                                        )}
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </div>
                                <Button variant="outline" size="sm" onClick={addItem}><Plus className="h-4 w-4 mr-1" /> Add Item</Button>
                                <p className="text-xs text-muted-foreground">Tip: click the search icon next to an item to pick it from your own materials (auto-fills unit, spec &amp; current rate).</p>
                            </div>
                        </fieldset>
                    </div>
                    <DialogFooter className="border-t pt-4 gap-2 sm:space-x-0">
                        <Button variant="outline" onClick={() => onOpenChange(false)}>{readOnly ? "Close" : "Cancel"}</Button>
                        {!readOnly && (
                            <>
                                <Button variant="outline" onClick={() => create(false)} disabled={saving || !shopId}>{quote ? "Save Changes" : "Create Quote"}</Button>
                                <Button onClick={() => create(true)} disabled={saving || !shopId}>Submit for Approval</Button>
                            </>
                        )}
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <OwnMaterialPicker open={pickerOpen} onOpenChange={setPickerOpen} materials={materials} onPick={onMaterialPicked} />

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
                                    <span className="font-bold">Flexible Mapping:</span> your file can have any column names/order. After uploading, you'll pick which column is the Item Name, Spec, UOM, Quantity, and Rate — the rest are ignored.
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl border border-emerald-100 bg-emerald-50/60">
                                    <p className="text-[11px] text-emerald-800">To avoid mapping issues, fill in our ready-made template and upload it here.</p>
                                    <Button type="button" variant="outline" size="sm" onClick={() => downloadQuoteItemTemplate({ includeRate: true }).catch(() => toast({ title: "Error", description: "Could not create the template.", variant: "destructive" }))}>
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
                                            { key: "rate", label: "Rate", desc: "Which column has your rate" },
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
                                                        {["itemName", "spec", "uom", "quantity", "rate", "description"].map((key) => {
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
                                                                {["itemName", "spec", "uom", "quantity", "rate", "description"].map((key) => {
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