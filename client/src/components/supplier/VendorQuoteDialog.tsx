import { useState, useEffect } from "react";
import * as XLSX from "xlsx";
import { matchToCatalog } from "@/lib/vendorQuoteClone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, Trash2, Search as SearchIcon, Upload, Loader2, Maximize2, Minimize2, Package, ChevronDown, Check, Download, FileText, Truck, X } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { downloadQuoteItemTemplate } from "@/lib/quoteItemTemplate";
import { changeType, lineAmount, quoteTotal, rupees, STATUS_LABEL, vqApi } from "@/lib/vendorQuotes";

function emptyItem(): any {
    return { itemName: "", description: "", uom: "", quantity: 1, spec: "", rate: "", hsn_code: "", sac_code: "" };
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

const INTER = { fontFamily: "'Inter', sans-serif" };
const LABEL = "text-sm font-semibold text-[#172033]";
const HEADING = "flex items-center gap-2 text-base font-bold text-[#172033]";
const PANEL = "rounded-xl bg-white shadow-sm ring-1 ring-[#E2E8F0]";
const BASE_FIELD = "border-[#E2E8F0] bg-white text-sm text-[#172033] md:text-sm placeholder:text-slate-400 focus-visible:ring-2 focus-visible:ring-blue-300 disabled:opacity-100 disabled:bg-slate-50 read-only:bg-slate-50";
const FIELD = `${BASE_FIELD} h-10 rounded-lg`;
const AREA = `${BASE_FIELD} resize-none rounded-lg`;
const CELL = `${BASE_FIELD} h-9 min-w-0 rounded-lg px-2.5 shadow-none`;
const SECONDARY = "gap-1.5 rounded-lg border-[#E2E8F0] bg-white font-semibold text-[#172033] shadow-sm hover:bg-slate-50";
/** Field name above a cell, shown only where rows are stacked and have no column headings. */
const MINI = "mb-1 block text-xs font-medium text-[#475467] xl:hidden";
const ITEM_GRID = "gap-2 px-3 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_168px_72px_84px_104px_104px_36px]";

/** Vendor copy of the admin "New Quote" dialog, limited to the vendor's own shop, with a Rate column. */
export function VendorQuoteDialog({ open, onOpenChange, onCreated, quote, cloneFrom = null }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: () => void; quote: any | null; cloneFrom?: any | null }) {
    const { toast } = useToast();
    const [title, setTitle] = useState("");
    const [description, setDescription] = useState("");
    const [validUntil, setValidUntil] = useState("");
    const [items, setItems] = useState<any[]>([emptyItem()]);
    const [terms, setTerms] = useState({ deliverySchedule: "", deliveryDate: "", completionPeriod: "", paymentTerms: "" });
    const setTerm = (patch: Partial<typeof terms>) => setTerms((prev) => ({ ...prev, ...patch }));
    const [saving, setSaving] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerForRow, setPickerForRow] = useState<number | null>(null);
    const [shops, setShops] = useState<any[]>([]);
    const [shopId, setShopId] = useState("");
    const [materials, setMaterials] = useState<any[]>([]);
    const canRevise = !!quote && quote.overall_status === "rejected";
    const readOnly = !!quote && quote.status !== "draft" && !canRevise;
    const rejections: string[] = canRevise
        ? (quote.items || []).filter((i: any) => i.decision === "rejected").map((i: any) => `${i.name}: ${i.reject_reason || "No reason given"}`)
        : [];
    const [matching, setMatching] = useState(false); // cloned items not yet checked against My Materials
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
            const source = quote || cloneFrom;
            // An expired date is not worth copying into a new quote.
            const expired = !quote && source?.valid_until < new Date().toLocaleDateString("en-CA");
            setTitle(source?.title || "");
            setDescription(source?.notes || "");
            setValidUntil(expired ? "" : source?.valid_until || "");
            const staleDelivery = !quote && source?.delivery_date < new Date().toLocaleDateString("en-CA");
            setTerms({
                deliverySchedule: source?.delivery_schedule || "",
                deliveryDate: staleDelivery ? "" : source?.delivery_date || "",
                completionPeriod: source?.completion_period || "",
                paymentTerms: source?.payment_terms || "",
            });
            setItems(source?.items?.length ? source.items.map(fromSaved) : [emptyItem()]);
            setShopId(source?.shop_id || "");
            setMaterials([]);
            setMatching(!!cloneFrom);
            setImportDialogOpen(false);
            setImportFileName(null);
            setImportHeaders([]);
            setImportRows([]);
            vqApi("/api/vendor-quotes/shops")
                .then((r) => {
                    setShops(r.shops);
                    setShopId((id) => (r.shops.some((s: any) => s.id === id) ? id : r.shops[0]?.id || ""));
                })
                .catch(showError);
        }
    }, [open]);

    useEffect(() => {
        if (!open || !shopId) return;
        let stale = false;
        vqApi(`/api/vendor-quotes/catalog?shopId=${shopId}`)
            .then((r) => {
                if (stale) return;
                setMaterials(r.materials);
                if (matching) {
                    setItems((prev) => matchToCatalog(prev, r.materials));
                    setMatching(false);
                }
            })
            .catch((e) => { if (!stale) showError(e); });
        return () => { stale = true; };
    }, [open, shopId, matching]); // matching: a clone can reuse the shop already selected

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
            hsn_code: m.hsn_code || "", sac_code: m.sac_code || "",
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
                hsn_code: own.hsn_code || "", sac_code: own.sac_code || "",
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
                shopId, title, notes: description, validUntil: validUntil || null, submit, ...terms,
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
                {/* The built-in close button (last child) is replaced by the one in the header. */}
                <DialogContent aria-describedby={undefined} style={INTER}
                    className={`flex flex-col gap-0 overflow-hidden border-0 bg-[#F8FAFC] p-0 text-[#172033] shadow-2xl [&>button:last-child]:hidden ${expanded
                        ? "h-[100dvh] max-h-none w-screen max-w-none rounded-none sm:max-w-none sm:rounded-none"
                        : "max-h-[92dvh] w-[96vw] max-w-[1240px] rounded-xl sm:max-w-[1240px] sm:rounded-xl"}`}>
                    <DialogHeader className="shrink-0 flex-row items-center justify-between gap-3 space-y-0 border-b border-[#E2E8F0] bg-white px-4 py-3 text-left sm:px-6">
                        <div className="flex min-w-0 items-center gap-3">
                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#2563EB]"><FileText className="h-5 w-5" /></span>
                            <DialogTitle className="truncate text-lg font-bold leading-tight" style={INTER}>{readOnly ? quote.quote_number : quote ? "Edit Quote" : cloneFrom ? "Clone Quote" : "New Quote"}</DialogTitle>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                            <Button type="button" variant="ghost" size="sm" className="h-9 gap-1.5 rounded-lg text-[#475467]" onClick={() => setExpanded((v) => !v)} title={expanded ? "Shrink" : "Full screen"}>
                                {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                                <span className="hidden sm:inline">{expanded ? "Shrink" : "Expand"}</span>
                            </Button>
                            <DialogClose asChild>
                                <Button type="button" variant="ghost" size="icon" className="h-9 w-9 rounded-lg text-[#475467]" aria-label="Close"><X className="h-5 w-5" /></Button>
                            </DialogClose>
                        </div>
                    </DialogHeader>

                    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
                        <fieldset disabled={readOnly} className="min-w-0 space-y-5">
                            {canRevise && (
                                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                                    <p className="font-semibold">This quote was rejected. Correct it and submit again.</p>
                                    <ul className="mt-1 list-disc pl-5">
                                        {rejections.map((r, i) => <li key={i} className="break-words">{r}</li>)}
                                    </ul>
                                </div>
                            )}
                            <section className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-2">
                                {shops.length > 1 && (
                                    <div className="space-y-1.5 md:col-span-2">
                                        <Label className={LABEL}>Shop</Label>
                                        <Select value={shopId} onValueChange={setShopId} disabled={readOnly || items.some((i) => i.materialId)}>
                                            <SelectTrigger className={FIELD}><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                {shops.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                )}
                                <div className="space-y-1.5">
                                    <Label htmlFor="vq-title" className={LABEL}>Title</Label>
                                    <Input id="vq-title" className={FIELD} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Cement & Steel Rate Quote" />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="vq-valid" className={LABEL}>Valid Until</Label>
                                    <Input id="vq-valid" className={FIELD} type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
                                </div>
                                <div className="space-y-1.5 md:col-span-2">
                                    <Label htmlFor="vq-description" className={LABEL}>Description</Label>
                                    <Textarea id="vq-description" className={`${AREA} min-h-[68px]`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional notes for the approver" />
                                </div>
                            </section>

                            <section className={`${PANEL} p-4 sm:p-5`}>
                                <h3 className={HEADING} style={INTER}><Truck className="h-4 w-4 text-[#2563EB]" /> Delivery, Completion &amp; Payment</h3>
                                <div className="mt-4 grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-2">
                                    <div className="space-y-1.5">
                                        <Label htmlFor="vq-delivery-date" className={LABEL}>Expected Delivery Date</Label>
                                        <Input id="vq-delivery-date" className={FIELD} type="date" value={terms.deliveryDate} onChange={(e) => setTerm({ deliveryDate: e.target.value })} />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="vq-completion" className={LABEL}>Completion Period</Label>
                                        <Input id="vq-completion" className={FIELD} maxLength={200} value={terms.completionPeriod} onChange={(e) => setTerm({ completionPeriod: e.target.value })} placeholder="e.g. 45 days from order" />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="vq-delivery" className={LABEL}>Delivery Schedule</Label>
                                        <Textarea id="vq-delivery" className={`${AREA} h-20`} maxLength={2000} value={terms.deliverySchedule} onChange={(e) => setTerm({ deliverySchedule: e.target.value })} placeholder="e.g. 50% in week 1, balance in week 3" />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="vq-payment" className={LABEL}>Payment Terms</Label>
                                        <Textarea id="vq-payment" className={`${AREA} h-20`} maxLength={2000} value={terms.paymentTerms} onChange={(e) => setTerm({ paymentTerms: e.target.value })} placeholder="e.g. 30% advance, 70% within 15 days of delivery" />
                                    </div>
                                </div>
                            </section>

                            <section>
                                <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                                    <div>
                                        <h3 className={HEADING} style={INTER}><Package className="h-4 w-4 text-[#2563EB]" /> Items</h3>
                                        <p className="text-[13px] text-[#475467]">Pick from your materials or type a new item.</p>
                                    </div>
                                    <div className="flex flex-wrap gap-2">
                                        <Button type="button" variant="outline" size="sm" className={SECONDARY} onClick={() => downloadQuoteItemTemplate({ includeRate: true }).catch(() => toast({ title: "Error", description: "Could not create the template.", variant: "destructive" }))}>
                                            <Download className="h-4 w-4" /> Download Template
                                        </Button>
                                        <Button type="button" variant="outline" size="sm" className={SECONDARY} onClick={() => setImportDialogOpen(true)}>
                                            <Upload className="h-4 w-4" /> Import from Excel
                                        </Button>
                                    </div>
                                </div>

                                <div className={`${PANEL} overflow-hidden`}>
                                    <div aria-hidden="true" className={`${ITEM_GRID} hidden border-b border-[#E2E8F0] bg-[#F8FAFC] py-2.5 text-xs font-semibold uppercase tracking-wide text-[#475467] xl:grid`}>
                                        <span>Item</span><span>Spec</span><span>HSN / SAC</span><span>UOM</span><span>Quantity</span><span>Rate</span><span className="text-right">Amount</span><span />
                                    </div>
                                    {items.map((it, idx) => (
                                        <div key={idx} className={`${ITEM_GRID} grid grid-cols-2 items-start border-b border-[#E2E8F0] py-3 sm:grid-cols-6 xl:py-2`}>
                                            <div className="col-span-2 min-w-0 sm:col-span-3 xl:col-span-1">
                                                <span className={MINI}>Item</span>
                                                <div className="flex items-center gap-1">
                                                    <Input className={CELL} aria-label="Item name" value={it.itemName} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { itemName: e.target.value })} placeholder="Item name" />
                                                    <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0 rounded-lg text-[#2563EB] hover:bg-blue-50" title="Pick from my materials" aria-label="Pick from my materials" onClick={() => openPickerForRow(idx)}>
                                                        <SearchIcon className="h-4 w-4" />
                                                    </Button>
                                                </div>
                                                {it.itemName && (
                                                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                                        <Badge variant="outline" className={`text-[10px] ${changeType(it.materialId ? "existing" : "new", it.currentRate, it.rate).className}`}>
                                                            {changeType(it.materialId ? "existing" : "new", it.currentRate, it.rate).label}
                                                        </Badge>
                                                        {it.materialId && <span className="text-[11px] text-[#475467]">Current {rupees(it.currentRate)}</span>}
                                                        {readOnly && <span className="text-[11px] font-medium">{STATUS_LABEL[it.decision]}{it.reject_reason ? `: ${it.reject_reason}` : ""}</span>}
                                                    </div>
                                                )}
                                            </div>
                                            <div className="col-span-2 min-w-0 sm:col-span-3 xl:col-span-1">
                                                <span className={MINI}>Spec</span>
                                                <Input className={CELL} aria-label="Specification" value={it.spec} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { spec: e.target.value })} placeholder="Specification" />
                                            </div>
                                            <div className="col-span-2 xl:col-span-1">
                                                <span className={MINI}>HSN / SAC</span>
                                                <div className="grid grid-cols-2 gap-1">
                                                    {(["hsn_code", "sac_code"] as const).map((key) => {
                                                        const label = key === "hsn_code" ? "HSN" : "SAC";
                                                        const fromMaterial = !!it.materialId && !!materials.find((m) => m.id === it.materialId)?.[key];
                                                        return (
                                                            <Input key={key} className={CELL} maxLength={50} aria-label={`${label} code`} placeholder={label}
                                                                title={`${label} code`} readOnly={fromMaterial} value={it[key] || ""}
                                                                onChange={(e) => setItem(idx, { [key]: e.target.value })} />
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                            <div>
                                                <span className={MINI}>UOM</span>
                                                <Input className={CELL} aria-label="UOM" value={it.uom} readOnly={!!it.materialId} onChange={(e) => setItem(idx, { uom: e.target.value })} placeholder="e.g. Kg" />
                                            </div>
                                            <div>
                                                <span className={MINI}>Quantity</span>
                                                <Input
                                                    className={CELL}
                                                    aria-label="Quantity"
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
                                            </div>
                                            <div>
                                                <span className={MINI}>Rate</span>
                                                <Input className={CELL} type="number" min="0" step="0.01" aria-label="Rate" placeholder="Rate"
                                                    onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                                    value={it.rate} onChange={(e) => setItem(idx, { rate: e.target.value })} />
                                            </div>
                                            <div className="min-w-0 text-right">
                                                <span className={MINI}>Amount</span>
                                                <p className="break-words text-sm font-semibold leading-9 tabular-nums">{rupees(lineAmount(it.quantity, it.rate))}</p>
                                            </div>
                                            <div className="col-span-2 flex justify-end sm:col-span-6 xl:col-span-1">
                                                {items.length > 1 && !readOnly && (
                                                    <Button type="button" variant="ghost" size="icon" className="h-9 w-9 rounded-lg text-[#475467] hover:bg-red-50 hover:text-red-600" aria-label="Remove item" onClick={() => removeItem(idx)}><Trash2 className="h-4 w-4" /></Button>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                    <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
                                        <Button type="button" variant="ghost" size="sm" className="h-9 gap-1.5 rounded-lg font-semibold text-[#2563EB] hover:bg-blue-50 hover:text-[#2563EB]" onClick={addItem}><Plus className="h-4 w-4" /> Add Item</Button>
                                        <div className="flex items-baseline gap-3 pr-1" aria-live="polite">
                                            <span className="text-sm font-medium text-[#475467]">Total Quote Amount</span>
                                            <span className="text-xl font-bold tabular-nums">{rupees(quoteTotal(items.map((it) => lineAmount(it.quantity, it.rate))))}</span>
                                        </div>
                                    </div>
                                </div>
                                <p className="mt-2 text-[13px] text-[#475467]">Tip: click the search icon next to an item to pick it from your own materials (auto-fills unit, spec &amp; current rate).</p>
                            </section>
                        </fieldset>
                    </div>

                    <DialogFooter className="shrink-0 flex-row flex-wrap justify-end gap-2 border-t border-[#E2E8F0] bg-white px-4 py-3 sm:space-x-0 sm:px-6">
                        <Button variant="ghost" className="h-10 rounded-lg px-4 font-semibold text-[#475467]" onClick={() => onOpenChange(false)}>{readOnly ? "Close" : "Cancel"}</Button>
                        {!readOnly && (
                            <>
                                {!canRevise && <Button variant="outline" className={`${SECONDARY} h-10 px-4`} onClick={() => create(false)} disabled={saving || !shopId || matching}>{quote ? "Save Changes" : "Create Quote"}</Button>}
                                <Button className="h-10 rounded-lg border-0 bg-[#2563EB] px-5 font-semibold text-white shadow-sm hover:bg-blue-700" onClick={() => create(true)} disabled={saving || !shopId || matching}>Submit for Approval</Button>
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