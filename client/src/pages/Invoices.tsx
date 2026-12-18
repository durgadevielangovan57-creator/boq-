import { Can } from "@/lib/access";
import { useCallback, useEffect, useRef, useState } from "react";
import { Layout } from "@/components/layout/Layout";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
    DialogFooter,
} from "@/components/ui/dialog";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import {
    Receipt,
    Plus,
    Search,
    Loader2,
    Trash2,
    Download,
    Send,
    Ban,
    IndianRupee,
    RefreshCw,
    Pencil,
    Bell,
    Undo2,
    UserPlus,
    CloudUpload,
    FileText,
    Calculator,
} from "lucide-react";
import { BoqProgressBillingTab } from "@/components/invoices/BoqProgressBillingTab";

/**
 * Invoices (Zoho Books) - brand-new, self-contained page.
 * All data lives in Zoho Books; this page talks only to the new
 * /api/zoho-books/invoices* endpoints. Nothing existing is touched.
 */

type InvoiceRow = {
    invoiceId: string;
    invoiceNumber: string;
    customerName: string;
    status: string;
    date: string;
    dueDate: string;
    referenceNumber: string;
    total: number;
    balance: number;
};
type Customer = { id: string; name: string; company: string; email: string; gstin: string };
type Tax = { id: string; name: string; percentage: number };
type Project = { id: string; name: string; client?: string };
type Line = {
    itemId: string; name: string; description: string; unit: string; hsn: string;
    quantity: string; rate: string; discount: string; taxId: string;
};
type DraftRow = {
    id: string; customerId: string; customerName: string; projectName: string; totalEstimate: number;
    status: string; zohoInvoiceId: string | null; zohoInvoiceNumber: string | null; createdBy: string; updatedAt: string;
};
type ZItem = { itemId: string; name: string; description: string; rate: number; unit: string; taxId: string; hsn: string };

const GST_TREATMENTS = [
    { v: "business_gst", l: "Registered Business - Regular" },
    { v: "business_gst_composition", l: "Registered Business - Composition" },
    { v: "consumer", l: "Consumer" },
    { v: "overseas", l: "Overseas" },
    { v: "business_none", l: "Unregistered Business" },
    { v: "sez", l: "Special Economic Zone" },
];
const STATES = [
    ["AN", "Andaman & Nicobar"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"], ["AS", "Assam"], ["BR", "Bihar"],
    ["CH", "Chandigarh"], ["CG", "Chhattisgarh"], ["DN", "Dadra & Nagar Haveli and Daman & Diu"], ["DL", "Delhi"], ["GA", "Goa"],
    ["GJ", "Gujarat"], ["HR", "Haryana"], ["HP", "Himachal Pradesh"], ["JK", "Jammu & Kashmir"], ["JH", "Jharkhand"],
    ["KA", "Karnataka"], ["KL", "Kerala"], ["LA", "Ladakh"], ["LD", "Lakshadweep"], ["MP", "Madhya Pradesh"], ["MH", "Maharashtra"],
    ["MN", "Manipur"], ["ML", "Meghalaya"], ["MZ", "Mizoram"], ["NL", "Nagaland"], ["OD", "Odisha"], ["PY", "Puducherry"],
    ["PB", "Punjab"], ["RJ", "Rajasthan"], ["SK", "Sikkim"], ["TN", "Tamil Nadu"], ["TS", "Telangana"], ["TR", "Tripura"],
    ["UP", "Uttar Pradesh"], ["UK", "Uttarakhand"], ["WB", "West Bengal"],
];
const TERMS = [
    { v: "0", l: "Due on Receipt" }, { v: "15", l: "Net 15" }, { v: "30", l: "Net 30" },
    { v: "45", l: "Net 45" }, { v: "60", l: "Net 60" },
];
const NONE = "none";

const STATUS_FILTERS = [
    { v: "all", l: "All" },
    { v: "draft", l: "Draft" },
    { v: "sent", l: "Sent" },
    { v: "unpaid", l: "Unpaid" },
    { v: "partially_paid", l: "Partially paid" },
    { v: "overdue", l: "Overdue" },
    { v: "paid", l: "Paid" },
    { v: "void", l: "Void" },
];

const statusClass = (s: string) => {
    switch (s) {
        case "paid": return "bg-emerald-100 text-emerald-700";
        case "overdue": return "bg-red-100 text-red-700";
        case "draft": return "bg-slate-100 text-slate-700";
        case "void": return "bg-zinc-200 text-zinc-600";
        case "partially_paid": return "bg-amber-100 text-amber-700";
        default: return "bg-blue-100 text-blue-700";
    }
};

const inr = (n: number) =>
    new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(n || 0);
const today = () => new Date().toISOString().slice(0, 10);
const emptyLine = (): Line => ({ itemId: "", name: "", description: "", unit: "", hsn: "", quantity: "1", rate: "", discount: "", taxId: "" });

async function api(path: string, init?: RequestInit) {
    const res = await apiFetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.message || `Request failed (${res.status})`);
    return data;
}

export default function Invoices() {
    const { toast } = useToast();

    // ---- list state
    const [rows, setRows] = useState<InvoiceRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [status, setStatus] = useState("all");
    const [search, setSearch] = useState("");
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    const [listError, setListError] = useState("");

    const load = useCallback(async () => {
        setLoading(true);
        setListError("");
        try {
            const qs = new URLSearchParams({ page: String(page) });
            if (status !== "all") qs.set("status", status);
            if (search.trim()) qs.set("search", search.trim());
            const d = await api(`/zoho-books/invoices?${qs.toString()}`);
            setRows(d.invoices || []);
            setHasMore(!!d.hasMore);
        } catch (e: any) {
            setRows([]);
            setListError(e.message);
        } finally {
            setLoading(false);
        }
    }, [status, search, page]);

    const [tab, setTab] = useState<"progress" | "drafts" | "zoho">("progress");

    // ---- local drafts list
    const [drafts, setDrafts] = useState<DraftRow[]>([]);
    const [draftsLoading, setDraftsLoading] = useState(true);
    const [draftsError, setDraftsError] = useState("");
    const loadDrafts = useCallback(async () => {
        setDraftsLoading(true);
        setDraftsError("");
        try {
            const d = await api("/zoho-books/invoice-drafts");
            setDrafts(d.drafts || []);
        } catch (e: any) {
            setDrafts([]);
            setDraftsError(e.message);
        } finally {
            setDraftsLoading(false);
        }
    }, []);
    useEffect(() => { loadDrafts(); }, [loadDrafts]);

    useEffect(() => {
        if (tab !== "zoho") return;
        const t = setTimeout(load, 300);
        return () => clearTimeout(t);
    }, [load, tab]);

    // ---- create / edit form state
    const [formOpen, setFormOpen] = useState(false);
    const [editId, setEditId] = useState<string | null>(null);
    // "draft" = local BOQ draft (new or edited); "zoho" = editing an invoice that already lives in Zoho Books
    const [formMode, setFormMode] = useState<"draft" | "zoho">("draft");
    const [saving, setSaving] = useState(false);
    const [customerQuery, setCustomerQuery] = useState("");
    const [customerResults, setCustomerResults] = useState<Customer[]>([]);
    const [customer, setCustomer] = useState<{ id: string; name: string; gstin?: string } | null>(null);
    const [taxes, setTaxes] = useState<Tax[]>([]);
    const [projects, setProjects] = useState<Project[]>([]);
    const [projectId, setProjectId] = useState(NONE);
    const [f, setF] = useState({
        invoiceNumber: "", orderNumber: "", date: today(), paymentTerms: "30", dueDate: "",
        salesperson: "", gstTreatment: "", placeOfSupply: "", taxInclusive: false,
        discountValue: "", discountType: "percent", discountBeforeTax: true,
        shipping: "", adjustment: "", adjustmentLabel: "", notes: "", terms: "",
    });
    const setField = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
    const [lines, setLines] = useState<Line[]>([emptyLine()]);
    const [itemQuery, setItemQuery] = useState<{ idx: number; q: string } | null>(null);
    const [itemResults, setItemResults] = useState<ZItem[]>([]);
    const custTimer = useRef<any>(null);
    const itemTimer = useRef<any>(null);

    // quick-create customer
    const [newCustOpen, setNewCustOpen] = useState(false);
    const [nc, setNc] = useState({ name: "", email: "", gstin: "", gstTreatment: "", placeOfSupply: "" });

    const loadLookups = async () => {
        try {
            const [t, p] = await Promise.all([api("/zoho-books/invoice-taxes"), api("/zoho-books/invoice-projects")]);
            setTaxes(t.taxes || []);
            setProjects(p.projects || []);
            return (p.projects || []) as Project[];
        } catch (e: any) {
            toast({ title: "Could not load taxes/projects", description: e.message, variant: "destructive" });
            return [] as Project[];
        }
    };

    const resetForm = () => {
        setCustomer(null); setCustomerQuery(""); setCustomerResults([]); setProjectId(NONE);
        setF({
            invoiceNumber: "", orderNumber: "", date: today(), paymentTerms: "30", dueDate: "",
            salesperson: "", gstTreatment: "", placeOfSupply: "", taxInclusive: false,
            discountValue: "", discountType: "percent", discountBeforeTax: true,
            shipping: "", adjustment: "", adjustmentLabel: "", notes: "", terms: "",
        });
        setLines([emptyLine()]);
    };

    const openCreate = () => {
        resetForm();
        setEditId(null);
        setFormMode("draft");
        setFormOpen(true);
        loadLookups();
    };

    // Re-open a saved local draft in the form.
    const openEditDraft = async (id: string) => {
        try {
            const d = await api(`/zoho-books/invoice-drafts/${id}`);
            const b = d.form || {};
            resetForm();
            setEditId(id);
            setFormMode("draft");
            setCustomer({ id: d.customerId, name: d.customerName });
            const hasCustomDue = !!b.dueDate && (b.paymentTerms === undefined || b.paymentTerms === "");
            setF((x) => ({
                ...x,
                invoiceNumber: b.invoiceNumber || "", orderNumber: b.orderNumber || "", date: b.date || today(),
                paymentTerms: hasCustomDue ? "custom" : b.paymentTerms !== undefined && b.paymentTerms !== "" ? String(b.paymentTerms) : "30",
                dueDate: b.dueDate || "", salesperson: b.salespersonName || "",
                gstTreatment: b.gstTreatment || "", placeOfSupply: b.placeOfSupply || "", taxInclusive: !!b.taxInclusive,
                discountValue: b.discountValue ? String(b.discountValue) : "", discountType: b.discountType || "percent",
                discountBeforeTax: b.discountBeforeTax !== false,
                shipping: b.shippingCharge ? String(b.shippingCharge) : "", adjustment: b.adjustment ? String(b.adjustment) : "",
                adjustmentLabel: b.adjustmentLabel || "", notes: b.notes || "", terms: b.terms || "",
            }));
            const ls = (b.lineItems || []).map((l: any) => ({
                itemId: l.itemId || "", name: l.name || "", description: l.description || "", unit: l.unit || "", hsn: l.hsn || "",
                quantity: String(l.quantity ?? "1"), rate: String(l.rate ?? ""), discount: l.discount ? String(l.discount) : "", taxId: l.taxId || "",
            }));
            setLines(ls.length ? ls : [emptyLine()]);
            setFormOpen(true);
            const projs = await loadLookups();
            const match = projs.find((p) => p.name === b.projectName);
            if (match) setProjectId(match.id);
        } catch (e: any) {
            toast({ title: "Could not open draft", description: e.message, variant: "destructive" });
        }
    };

    const openEdit = (d: any) => {
        resetForm();
        setEditId(d.invoiceId);
        setFormMode("zoho");
        setCustomer({ id: d.customerId, name: d.customerName });
        setF((x) => ({
            ...x,
            orderNumber: d.referenceNumber || "", date: d.date || today(),
            paymentTerms: d.paymentTerms === "" || d.paymentTerms == null ? "30" : String(d.paymentTerms),
            dueDate: d.dueDate || "", salesperson: d.salespersonName || "",
            gstTreatment: d.gstTreatment || "", placeOfSupply: d.placeOfSupply || "", taxInclusive: !!d.taxInclusive,
            discountValue: d.discountValue ? String(d.discountValue) : "", discountType: d.discountType || "percent",
            discountBeforeTax: d.discountBeforeTax !== false,
            shipping: d.shippingCharge ? String(d.shippingCharge) : "", adjustment: d.adjustment ? String(d.adjustment) : "",
            adjustmentLabel: d.adjustmentLabel || "", notes: d.notes || "", terms: d.terms || "",
        }));
        setLines((d.lineItems || []).map((l: any) => ({
            itemId: l.itemId, name: l.name, description: l.description, unit: l.unit, hsn: l.hsn,
            quantity: String(l.quantity), rate: String(l.rate), discount: l.discount ? String(l.discount) : "", taxId: l.taxId,
        })));
        setDetail(null);
        setFormOpen(true);
        loadLookups();
    };

    const pickCustomer = async (c: { id: string; name: string; gstin?: string }) => {
        setCustomer(c);
        setCustomerResults([]);
        try {
            const d = await api(`/zoho-books/invoice-customers/${c.id}`);
            setF((x) => ({
                ...x,
                gstTreatment: d.gstTreatment || x.gstTreatment,
                placeOfSupply: d.placeOfSupply || x.placeOfSupply,
                paymentTerms: d.paymentTerms != null && d.paymentTerms !== "" ? String(d.paymentTerms) : x.paymentTerms,
            }));
        } catch { /* defaults are optional */ }
    };

    const onCustomerQuery = (v: string) => {
        setCustomerQuery(v);
        clearTimeout(custTimer.current);
        if (v.trim().length < 2) return setCustomerResults([]);
        custTimer.current = setTimeout(async () => {
            try {
                const d = await api(`/zoho-books/invoice-customers/search?q=${encodeURIComponent(v.trim())}`);
                setCustomerResults(d.customers || []);
            } catch { setCustomerResults([]); }
        }, 350);
    };

    const onItemQuery = (idx: number, q: string) => {
        setLine(idx, { name: q, itemId: "" });
        setItemQuery({ idx, q });
        clearTimeout(itemTimer.current);
        if (q.trim().length < 2) return setItemResults([]);
        itemTimer.current = setTimeout(async () => {
            try {
                const d = await api(`/zoho-books/invoice-items/search?q=${encodeURIComponent(q.trim())}`);
                setItemResults(d.items || []);
            } catch { setItemResults([]); }
        }, 350);
    };

    const pickItem = (idx: number, it: ZItem) => {
        setLine(idx, { itemId: it.itemId, name: it.name, description: it.description, rate: String(it.rate), unit: it.unit, taxId: it.taxId, hsn: it.hsn });
        setItemQuery(null);
        setItemResults([]);
    };

    const setLine = (i: number, patch: Partial<Line>) =>
        setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

    // Estimate only - Zoho Books calculates the final figures.
    const calc = () => {
        let sub = 0, tax = 0;
        lines.forEach((l) => {
            const amt = (Number(l.quantity) || 0) * (Number(l.rate) || 0) * (1 - (Number(l.discount) || 0) / 100);
            const pct = taxes.find((t) => t.id === l.taxId)?.percentage || 0;
            sub += amt;
            tax += f.taxInclusive ? amt - amt / (1 + pct / 100) : (amt * pct) / 100;
        });
        const dv = Number(f.discountValue) || 0;
        const disc = f.discountType === "percent" ? (sub * dv) / 100 : dv;
        const total = (f.taxInclusive ? sub : sub + tax) - disc + (Number(f.shipping) || 0) + (Number(f.adjustment) || 0);
        return { sub, tax, disc, total };
    };
    const totals = calc();

    const createCustomer = async () => {
        try {
            const d = await api("/zoho-books/invoice-customers", { method: "POST", body: JSON.stringify(nc) });
            toast({ title: "Customer created in Zoho Books" });
            setNewCustOpen(false);
            setNc({ name: "", email: "", gstin: "", gstTreatment: "", placeOfSupply: "" });
            pickCustomer({ id: d.id, name: d.name, gstin: d.gstin });
        } catch (e: any) {
            toast({ title: "Could not create customer", description: e.message, variant: "destructive" });
        }
    };

    const submitForm = async () => {
        if (!customer) return toast({ title: "Select a customer", variant: "destructive" });
        const project = projects.find((p) => p.id === projectId);
        const useTerms = f.paymentTerms !== "custom";
        setSaving(true);
        try {
            const body = {
                customerId: customer.id,
                invoiceNumber: f.invoiceNumber || undefined,
                orderNumber: f.orderNumber, projectName: project?.name,
                date: f.date,
                paymentTerms: useTerms ? f.paymentTerms : undefined,
                dueDate: !useTerms ? f.dueDate : undefined,
                salespersonName: f.salesperson,
                gstTreatment: f.gstTreatment || undefined, placeOfSupply: f.placeOfSupply || undefined,
                taxInclusive: f.taxInclusive,
                discountValue: Number(f.discountValue) || 0, discountType: f.discountType, discountBeforeTax: f.discountBeforeTax,
                shippingCharge: Number(f.shipping) || 0, adjustment: Number(f.adjustment) || 0, adjustmentLabel: f.adjustmentLabel,
                notes: f.notes, terms: f.terms,
                lineItems: lines.map((l) => ({
                    itemId: l.itemId || undefined, name: l.name, description: l.description, unit: l.unit, hsn: l.hsn,
                    quantity: Number(l.quantity), rate: Number(l.rate), discount: Number(l.discount) || 0, taxId: l.taxId || undefined,
                })),
            };
            if (formMode === "draft") {
                const payload = { ...body, customerName: customer.name, totalEstimate: totals.total };
                await api(editId ? `/zoho-books/invoice-drafts/${editId}` : "/zoho-books/invoice-drafts", {
                    method: editId ? "PUT" : "POST",
                    body: JSON.stringify(payload),
                });
                toast({ title: "Draft saved", description: "Saved in BOQ only. Use \"Move to Zoho Books\" when you are ready." });
                setFormOpen(false);
                setTab("drafts");
                loadDrafts();
            } else {
                const d = await api(`/zoho-books/invoices/${editId}`, { method: "PUT", body: JSON.stringify(body) });
                toast({ title: "Invoice updated", description: d.invoiceNumber ? `${d.invoiceNumber} saved in Zoho Books.` : undefined });
                setFormOpen(false);
                load();
            }
        } catch (e: any) {
            toast({ title: "Could not save invoice", description: e.message, variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    // ---- move draft -> Zoho Books
    const [pushTarget, setPushTarget] = useState<DraftRow | null>(null);
    const [pushSent, setPushSent] = useState(false);
    const [pushing, setPushing] = useState(false);

    const confirmPush = async () => {
        if (!pushTarget) return;
        setPushing(true);
        try {
            const d = await api(`/zoho-books/invoice-drafts/${pushTarget.id}/push`, {
                method: "POST",
                body: JSON.stringify({ markAsSent: pushSent }),
            });
            toast({ title: "Moved to Zoho Books", description: `Created as ${d.invoiceNumber}${d.markedAsSent ? " (marked as sent)" : " (draft in Zoho)"}.` });
            setPushTarget(null);
            setPushSent(false);
            loadDrafts();
        } catch (e: any) {
            toast({ title: "Could not move to Zoho Books", description: e.message, variant: "destructive" });
            loadDrafts();
        } finally {
            setPushing(false);
        }
    };

    const deleteDraft = async (d: DraftRow) => {
        if (!window.confirm(`Delete this draft for ${d.customerName}?`)) return;
        try {
            await api(`/zoho-books/invoice-drafts/${d.id}`, { method: "DELETE" });
            toast({ title: "Draft deleted" });
            loadDrafts();
        } catch (e: any) {
            toast({ title: "Could not delete draft", description: e.message, variant: "destructive" });
        }
    };

    // ---- detail dialog state
    const [detail, setDetail] = useState<any>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [busy, setBusy] = useState("");
    const [payAmount, setPayAmount] = useState("");
    const [payMode, setPayMode] = useState("cash");
    const [payRef, setPayRef] = useState("");

    const openDetail = async (id: string) => {
        setDetail({ invoiceId: id });
        setDetailLoading(true);
        try {
            const d = await api(`/zoho-books/invoices/${id}`);
            setDetail(d);
            setPayAmount(d.balance > 0 ? String(d.balance) : "");
            setPayRef("");
        } catch (e: any) {
            toast({ title: "Could not load invoice", description: e.message, variant: "destructive" });
            setDetail(null);
        } finally {
            setDetailLoading(false);
        }
    };

    const act = async (name: string, fn: () => Promise<any>, okMsg: string, closeAfter = false) => {
        setBusy(name);
        try {
            await fn();
            toast({ title: okMsg });
            if (closeAfter) setDetail(null); else await openDetail(detail.invoiceId);
            load();
        } catch (e: any) {
            toast({ title: "Action failed", description: e.message, variant: "destructive" });
        } finally {
            setBusy("");
        }
    };

    const post = (path: string, body?: any) =>
        api(`/zoho-books/invoices/${detail.invoiceId}${path}`, { method: "POST", body: body ? JSON.stringify(body) : undefined });

    const sendInvoice = () => {
        const email = window.prompt("Email invoice to (leave blank to only mark as sent):", detail?.email || "");
        if (email === null) return;
        act("send", () => post("/send", { toEmails: email.trim() ? [email.trim()] : [] }), email.trim() ? "Invoice emailed" : "Marked as sent");
    };
    const voidInvoice = () => {
        if (!window.confirm(`Void invoice ${detail?.invoiceNumber}?`)) return;
        act("void", () => post("/void"), "Invoice voided");
    };
    const deleteInvoice = () => {
        if (!window.confirm(`Delete draft invoice ${detail?.invoiceNumber}? This cannot be undone.`)) return;
        act("delete", () => api(`/zoho-books/invoices/${detail.invoiceId}`, { method: "DELETE" }), "Invoice deleted", true);
    };
    const toDraft = () => act("draft", () => post("/draft"), "Reverted to draft");
    const remind = () => act("remind", () => post("/reminder"), "Payment reminder sent");
    const recordPayment = () =>
        act("pay", () => post("/payments", { amount: Number(payAmount), mode: payMode, reference: payRef, date: today() }), "Payment recorded");

    const downloadPdf = async () => {
        setBusy("pdf");
        try {
            const res = await apiFetch(`/zoho-books/invoices/${detail.invoiceId}/pdf`);
            if (!res.ok) throw new Error("Could not download PDF.");
            const url = URL.createObjectURL(await res.blob());
            const a = document.createElement("a");
            a.href = url;
            a.download = `${detail.invoiceNumber || "invoice"}.pdf`;
            a.click();
            URL.revokeObjectURL(url);
        } catch (e: any) {
            toast({ title: "Download failed", description: e.message, variant: "destructive" });
        } finally {
            setBusy("");
        }
    };

    const isDraft = detail?.status === "draft";
    const isClosed = detail?.status === "void" || detail?.status === "paid";

    return (
        <Layout>
            <div className="space-y-6">
                <div className="flex flex-wrap justify-between items-center gap-3">
                    <div>
                        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
                            <Receipt className="h-7 w-7 text-indigo-600" />
                            Invoices
                        </h1>
                        <p className="text-muted-foreground mt-1">Create invoices as drafts here, then move them to Zoho Books when ready.</p>
                    </div>
                    <div className="flex gap-2">
                        {tab !== "progress" && (
                            <Button variant="outline" onClick={() => (tab === "zoho" ? load() : loadDrafts())} disabled={tab === "zoho" ? loading : draftsLoading}>
                                <RefreshCw className={`h-4 w-4 mr-2 ${(tab === "zoho" ? loading : draftsLoading) ? "animate-spin" : ""}`} /> Refresh
                            </Button>
                        )}
                        <Can module="invoices" action="create">
                            <Button variant="outline" onClick={() => setTab("progress")}><Calculator className="h-4 w-4 mr-2" /> Auto-Draft from BOQ</Button>
                            <Button onClick={openCreate}><Plus className="h-4 w-4 mr-2" /> New Manual Invoice</Button>
                        </Can>
                    </div>
                </div>

                <div className="flex flex-wrap gap-1 border-b">
                    <button type="button" onClick={() => setTab("progress")}
                        className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px cursor-pointer ${tab === "progress" ? "border-indigo-600 text-indigo-700" : "border-transparent text-muted-foreground"}`}>
                        BOQ Progress Billing
                    </button>
                    <button type="button" onClick={() => setTab("drafts")}
                        className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px cursor-pointer ${tab === "drafts" ? "border-indigo-600 text-indigo-700" : "border-transparent text-muted-foreground"}`}>
                        Manual Drafts (BOQ){drafts.filter((d) => d.status === "draft").length ? ` · ${drafts.filter((d) => d.status === "draft").length}` : ""}
                    </button>
                    <button type="button" onClick={() => setTab("zoho")}
                        className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px cursor-pointer ${tab === "zoho" ? "border-indigo-600 text-indigo-700" : "border-transparent text-muted-foreground"}`}>
                        In Zoho Books
                    </button>
                </div>

                {tab === "progress" && (
                    <BoqProgressBillingTab onOpenZohoInvoice={openDetail} />
                )}

                {tab === "drafts" && (
                    <Card>
                        <CardContent className="p-0 overflow-x-auto">
                            <table className="w-full text-sm">
                                <thead className="bg-slate-50 text-left text-xs uppercase text-muted-foreground">
                                    <tr>
                                        <th className="p-3">Customer</th><th className="p-3">Project</th>
                                        <th className="p-3 text-right">Est. total</th><th className="p-3">Updated</th>
                                        <th className="p-3">By</th><th className="p-3">Status</th><th className="p-3 text-right">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {draftsLoading && <tr><td colSpan={7} className="p-8 text-center"><Loader2 className="h-5 w-5 animate-spin inline" /></td></tr>}
                                    {!draftsLoading && draftsError && <tr><td colSpan={7} className="p-8 text-center text-red-600">{draftsError}</td></tr>}
                                    {!draftsLoading && !draftsError && drafts.length === 0 && (
                                        <tr><td colSpan={7} className="p-8 text-center text-muted-foreground"><FileText className="h-6 w-6 inline mb-1" /><br />No drafts yet. Click “New Invoice” to create one.</td></tr>
                                    )}
                                    {!draftsLoading && drafts.map((d) => (
                                        <tr key={d.id} className="border-t">
                                            <td className="p-3 font-medium">{d.customerName}</td>
                                            <td className="p-3 text-muted-foreground">{d.projectName || "—"}</td>
                                            <td className="p-3 text-right">{inr(d.totalEstimate)}</td>
                                            <td className="p-3">{d.updatedAt ? new Date(d.updatedAt).toLocaleDateString("en-IN") : ""}</td>
                                            <td className="p-3">{d.createdBy || "—"}</td>
                                            <td className="p-3">
                                                {d.status === "pushed"
                                                    ? <Badge variant="secondary" className="bg-emerald-100 text-emerald-700">In Zoho · {d.zohoInvoiceNumber}</Badge>
                                                    : d.status === "pushing"
                                                        ? <Badge variant="secondary" className="bg-amber-100 text-amber-700">Moving…</Badge>
                                                        : <Badge variant="secondary" className="bg-slate-100 text-slate-700">Draft</Badge>}
                                            </td>
                                            <td className="p-3 text-right whitespace-nowrap">
                                                {d.status === "draft" && (
                                                    <>
                                                        <Can module="invoices" action="edit">
                                                            <Button size="sm" variant="ghost" onClick={() => openEditDraft(d.id)}><Pencil className="h-4 w-4 mr-1" /> Edit</Button>
                                                        </Can>
                                                        <Button size="sm" onClick={() => { setPushSent(false); setPushTarget(d); }}><CloudUpload className="h-4 w-4 mr-1" /> Move to Zoho Books</Button>
                                                        <Can module="invoices" action="delete">
                                                            <Button size="sm" variant="ghost" onClick={() => deleteDraft(d)}><Trash2 className="h-4 w-4" /></Button>
                                                        </Can>
                                                    </>
                                                )}
                                                {d.status === "pushed" && d.zohoInvoiceId && (
                                                    <Button size="sm" variant="outline" onClick={() => openDetail(d.zohoInvoiceId!)}>View in Zoho</Button>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </CardContent>
                    </Card>
                )}

                {tab === "zoho" && (
                    <>
                        <div className="flex flex-wrap gap-3">
                            <div className="relative flex-1 min-w-[220px] max-w-md">
                                <Search className="h-4 w-4 absolute left-3 top-3 text-muted-foreground" />
                                <Input className="pl-9" placeholder="Search invoice #, customer, reference…" value={search}
                                    onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
                            </div>
                            <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
                                <SelectTrigger className="w-[180px]"><SelectValue /></SelectTrigger>
                                <SelectContent>{STATUS_FILTERS.map((x) => <SelectItem key={x.v} value={x.v}>{x.l}</SelectItem>)}</SelectContent>
                            </Select>
                        </div>

                        <Card>
                            <CardContent className="p-0 overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead className="bg-slate-50 text-left text-xs uppercase text-muted-foreground">
                                        <tr>
                                            <th className="p-3">Invoice #</th><th className="p-3">Customer</th><th className="p-3">Order / Project</th>
                                            <th className="p-3">Date</th><th className="p-3">Due</th>
                                            <th className="p-3 text-right">Total</th><th className="p-3 text-right">Balance</th><th className="p-3">Status</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {loading && <tr><td colSpan={8} className="p-8 text-center"><Loader2 className="h-5 w-5 animate-spin inline" /></td></tr>}
                                        {!loading && listError && <tr><td colSpan={8} className="p-8 text-center text-red-600">{listError}</td></tr>}
                                        {!loading && !listError && rows.length === 0 && <tr><td colSpan={8} className="p-8 text-center text-muted-foreground">No invoices found.</td></tr>}
                                        {!loading && rows.map((r) => (
                                            <tr key={r.invoiceId} className="border-t hover:bg-slate-50 cursor-pointer" onClick={() => openDetail(r.invoiceId)}>
                                                <td className="p-3 font-medium text-indigo-700">{r.invoiceNumber}</td>
                                                <td className="p-3">{r.customerName}</td>
                                                <td className="p-3 text-muted-foreground">{r.referenceNumber || "—"}</td>
                                                <td className="p-3">{r.date}</td>
                                                <td className="p-3">{r.dueDate}</td>
                                                <td className="p-3 text-right">{inr(r.total)}</td>
                                                <td className="p-3 text-right">{inr(r.balance)}</td>
                                                <td className="p-3"><Badge className={statusClass(r.status)} variant="secondary">{r.status.replace("_", " ")}</Badge></td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </CardContent>
                        </Card>

                        <div className="flex justify-end gap-2">
                            <Button variant="outline" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                            <Button variant="outline" disabled={!hasMore || loading} onClick={() => setPage((p) => p + 1)}>Next</Button>
                        </div>
                    </>
                )}
            </div>

            {/* ---------------- Create / Edit dialog ---------------- */}
            <Dialog open={formOpen} onOpenChange={setFormOpen}>
                <DialogContent className="max-w-4xl max-h-[92vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>{formMode === "zoho" ? "Edit Zoho Invoice" : editId ? "Edit Draft" : "New Invoice (Draft)"}</DialogTitle>
                        <DialogDescription>{formMode === "zoho" ? "Changes are saved to the same invoice in Zoho Books." : "Saved in BOQ only. Nothing is sent to Zoho Books until you click “Move to Zoho Books”."}</DialogDescription>
                    </DialogHeader>

                    <div className="space-y-4">
                        {/* Customer */}
                        <div>
                            <div className="flex items-center justify-between">
                                <Label>Customer *</Label>
                                {formMode === "draft" && <Button size="sm" variant="ghost" onClick={() => setNewCustOpen(true)}><UserPlus className="h-4 w-4 mr-1" /> New customer</Button>}
                            </div>
                            {customer ? (
                                <div className="flex items-center justify-between border rounded-md p-2 mt-1">
                                    <span>{customer.name}{customer.gstin ? ` · ${customer.gstin}` : ""}</span>
                                    {formMode === "draft" && <Button size="sm" variant="ghost" onClick={() => setCustomer(null)}>Change</Button>}
                                </div>
                            ) : (
                                <div className="relative mt-1">
                                    <Input placeholder="Type 2+ letters to search Zoho customers…" value={customerQuery} onChange={(e) => onCustomerQuery(e.target.value)} />
                                    {customerResults.length > 0 && (
                                        <div className="absolute z-30 w-full bg-white border rounded-md shadow max-h-56 overflow-auto">
                                            {customerResults.map((c) => (
                                                <button key={c.id} type="button" className="block w-full text-left px-3 py-2 hover:bg-slate-100 text-sm" onClick={() => pickCustomer(c)}>
                                                    {c.name}{c.company && c.company !== c.name ? ` (${c.company})` : ""}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Header fields */}
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div><Label>Invoice # (blank = auto)</Label><Input className="mt-1" value={f.invoiceNumber} disabled={formMode === "zoho"} onChange={(e) => setField({ invoiceNumber: e.target.value })} placeholder="Auto-generated" /></div>
                            <div><Label>Order number</Label><Input className="mt-1" value={f.orderNumber} onChange={(e) => setField({ orderNumber: e.target.value })} placeholder="PO / order ref" /></div>
                            <div><Label>Invoice date</Label><Input type="date" className="mt-1" value={f.date} onChange={(e) => setField({ date: e.target.value })} /></div>
                            <div>
                                <Label>Terms</Label>
                                <Select value={f.paymentTerms} onValueChange={(v) => setField({ paymentTerms: v })}>
                                    <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {TERMS.map((t) => <SelectItem key={t.v} value={t.v}>{t.l}</SelectItem>)}
                                        <SelectItem value="custom">Custom due date</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            {f.paymentTerms === "custom" && (
                                <div><Label>Due date</Label><Input type="date" className="mt-1" value={f.dueDate} onChange={(e) => setField({ dueDate: e.target.value })} /></div>
                            )}
                            <div><Label>Salesperson</Label><Input className="mt-1" value={f.salesperson} onChange={(e) => setField({ salesperson: e.target.value })} /></div>
                            <div>
                                <Label>BOQ project (link)</Label>
                                <Select value={projectId} onValueChange={setProjectId}>
                                    <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE}>None</SelectItem>
                                        {projects.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div>
                                <Label>GST treatment</Label>
                                <Select value={f.gstTreatment || NONE} onValueChange={(v) => setField({ gstTreatment: v === NONE ? "" : v })}>
                                    <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE}>From customer</SelectItem>
                                        {GST_TREATMENTS.map((g) => <SelectItem key={g.v} value={g.v}>{g.l}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div>
                                <Label>Place of supply</Label>
                                <Select value={f.placeOfSupply || NONE} onValueChange={(v) => setField({ placeOfSupply: v === NONE ? "" : v })}>
                                    <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                    <SelectContent className="max-h-64">
                                        <SelectItem value={NONE}>From customer</SelectItem>
                                        {STATES.map(([c, n]) => <SelectItem key={c} value={c}>{n} ({c})</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        {/* Line items */}
                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <Label>Line items</Label>
                                <label className="flex items-center gap-2 text-xs">
                                    <input type="checkbox" checked={f.taxInclusive} onChange={(e) => setField({ taxInclusive: e.target.checked })} /> Rates are tax inclusive
                                </label>
                            </div>
                            {lines.map((l, i) => (
                                <div key={i} className="grid grid-cols-12 gap-2 items-start border rounded-md p-2">
                                    <div className="col-span-12 sm:col-span-4 relative">
                                        <Input placeholder="Type to pick a Zoho item, or enter a name" value={l.name} onChange={(e) => onItemQuery(i, e.target.value)}
                                            onBlur={() => setTimeout(() => setItemQuery((q) => (q?.idx === i ? null : q)), 200)} />
                                        {itemQuery?.idx === i && itemResults.length > 0 && (
                                            <div className="absolute z-30 w-full bg-white border rounded-md shadow max-h-52 overflow-auto">
                                                {itemResults.map((it) => (
                                                    <button key={it.itemId} type="button" className="block w-full text-left px-3 py-2 hover:bg-slate-100 text-sm" onMouseDown={() => pickItem(i, it)}>
                                                        {it.name} <span className="text-xs text-muted-foreground">· {inr(it.rate)}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <Input className="col-span-3 sm:col-span-1" type="number" min="0" placeholder="Qty" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                                    <Input className="col-span-3 sm:col-span-1" placeholder="Unit" value={l.unit} onChange={(e) => setLine(i, { unit: e.target.value })} />
                                    <Input className="col-span-3 sm:col-span-2" type="number" min="0" placeholder="Rate" value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} />
                                    <Input className="col-span-3 sm:col-span-1" type="number" min="0" max="100" placeholder="Disc %" value={l.discount} onChange={(e) => setLine(i, { discount: e.target.value })} />
                                    <Select value={l.taxId || NONE} onValueChange={(v) => setLine(i, { taxId: v === NONE ? "" : v })}>
                                        <SelectTrigger className="col-span-10 sm:col-span-2"><SelectValue placeholder="Tax" /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value={NONE}>No tax</SelectItem>
                                            {taxes.map((t) => <SelectItem key={t.id} value={t.id}>{t.name} ({t.percentage}%)</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                    <Button variant="ghost" size="icon" className="col-span-2 sm:col-span-1" disabled={lines.length === 1}
                                        onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))}><Trash2 className="h-4 w-4" /></Button>
                                    <Input className="col-span-9 sm:col-span-10" placeholder="Description (optional)" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} />
                                    <Input className="col-span-3 sm:col-span-2" placeholder="HSN/SAC" value={l.hsn} onChange={(e) => setLine(i, { hsn: e.target.value })} />
                                </div>
                            ))}
                            <Button variant="outline" size="sm" onClick={() => setLines((ls) => [...ls, emptyLine()])}><Plus className="h-4 w-4 mr-1" /> Add line</Button>
                        </div>

                        {/* Charges + totals */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="space-y-3">
                                <div>
                                    <Label>Discount</Label>
                                    <div className="flex gap-2 mt-1">
                                        <Input type="number" min="0" value={f.discountValue} onChange={(e) => setField({ discountValue: e.target.value })} />
                                        <Select value={f.discountType} onValueChange={(v) => setField({ discountType: v })}>
                                            <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
                                            <SelectContent><SelectItem value="percent">%</SelectItem><SelectItem value="amount">₹ amount</SelectItem></SelectContent>
                                        </Select>
                                    </div>
                                    <label className="flex items-center gap-2 text-xs mt-1">
                                        <input type="checkbox" checked={f.discountBeforeTax} onChange={(e) => setField({ discountBeforeTax: e.target.checked })} /> Apply discount before tax
                                    </label>
                                </div>
                                <div className="grid grid-cols-2 gap-2">
                                    <div><Label>Shipping charges</Label><Input className="mt-1" type="number" value={f.shipping} onChange={(e) => setField({ shipping: e.target.value })} /></div>
                                    <div><Label>Adjustment</Label><Input className="mt-1" type="number" value={f.adjustment} onChange={(e) => setField({ adjustment: e.target.value })} placeholder="+ or −" /></div>
                                </div>
                                {Number(f.adjustment) !== 0 && f.adjustment !== "" && (
                                    <Input placeholder="Adjustment label (e.g. Round off)" value={f.adjustmentLabel} onChange={(e) => setField({ adjustmentLabel: e.target.value })} />
                                )}
                            </div>
                            <div className="border rounded-md p-3 text-sm space-y-1 self-start">
                                <div className="flex justify-between"><span>Sub-total</span><span>{inr(totals.sub)}</span></div>
                                <div className="flex justify-between"><span>Tax</span><span>{inr(totals.tax)}</span></div>
                                <div className="flex justify-between"><span>Discount</span><span>− {inr(totals.disc)}</span></div>
                                <div className="flex justify-between font-semibold border-t pt-1"><span>Estimated total</span><span>{inr(totals.total)}</span></div>
                                <p className="text-xs text-muted-foreground">Final amounts are calculated by Zoho Books.</p>
                            </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div><Label>Customer notes</Label><Textarea className="mt-1" value={f.notes} onChange={(e) => setField({ notes: e.target.value })} /></div>
                            <div><Label>Terms &amp; conditions</Label><Textarea className="mt-1" value={f.terms} onChange={(e) => setField({ terms: e.target.value })} /></div>
                        </div>

                    </div>

                    <DialogFooter>
                        <Button variant="outline" onClick={() => setFormOpen(false)}>Cancel</Button>
                        <Button onClick={submitForm} disabled={saving}>
                            {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} {formMode === "zoho" ? "Save changes" : "Save draft"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* ---------------- New customer dialog ---------------- */}
            <Dialog open={newCustOpen} onOpenChange={setNewCustOpen}>
                <DialogContent className="max-w-md">
                    <DialogHeader><DialogTitle>New customer</DialogTitle><DialogDescription>Created in Zoho Books.</DialogDescription></DialogHeader>
                    <div className="space-y-3">
                        <div><Label>Name *</Label><Input className="mt-1" value={nc.name} onChange={(e) => setNc({ ...nc, name: e.target.value })} /></div>
                        <div><Label>Email</Label><Input className="mt-1" value={nc.email} onChange={(e) => setNc({ ...nc, email: e.target.value })} /></div>
                        <div><Label>GSTIN</Label><Input className="mt-1" value={nc.gstin} onChange={(e) => setNc({ ...nc, gstin: e.target.value })} /></div>
                        <div>
                            <Label>GST treatment</Label>
                            <Select value={nc.gstTreatment || NONE} onValueChange={(v) => setNc({ ...nc, gstTreatment: v === NONE ? "" : v })}>
                                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                <SelectContent><SelectItem value={NONE}>Not set</SelectItem>{GST_TREATMENTS.map((g) => <SelectItem key={g.v} value={g.v}>{g.l}</SelectItem>)}</SelectContent>
                            </Select>
                        </div>
                        <div>
                            <Label>Place of supply</Label>
                            <Select value={nc.placeOfSupply || NONE} onValueChange={(v) => setNc({ ...nc, placeOfSupply: v === NONE ? "" : v })}>
                                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                                <SelectContent className="max-h-64"><SelectItem value={NONE}>Not set</SelectItem>{STATES.map(([c, n]) => <SelectItem key={c} value={c}>{n} ({c})</SelectItem>)}</SelectContent>
                            </Select>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setNewCustOpen(false)}>Cancel</Button>
                        <Button onClick={createCustomer} disabled={!nc.name.trim()}>Create</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* ---------------- Move draft to Zoho Books ---------------- */}
            <Dialog open={!!pushTarget} onOpenChange={(o) => !o && !pushing && setPushTarget(null)}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>Move to Zoho Books?</DialogTitle>
                        <DialogDescription>
                            This creates the invoice for {pushTarget?.customerName} ({inr(pushTarget?.totalEstimate || 0)} est.) in Zoho Books. After this the draft is locked here and you manage the invoice from the “In Zoho Books” tab.
                        </DialogDescription>
                    </DialogHeader>
                    <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={pushSent} onChange={(e) => setPushSent(e.target.checked)} />
                        Also mark as sent (otherwise it stays a draft in Zoho)
                    </label>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setPushTarget(null)} disabled={pushing}>Cancel</Button>
                        <Button onClick={confirmPush} disabled={pushing}>
                            {pushing && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Move to Zoho Books
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* ---------------- Detail dialog ---------------- */}
            <Dialog open={!!detail} onOpenChange={(o) => !o && setDetail(null)}>
                <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                    {detailLoading || !detail?.invoiceNumber ? (
                        <div className="p-10 text-center"><Loader2 className="h-6 w-6 animate-spin inline" /></div>
                    ) : (
                        <>
                            <DialogHeader>
                                <DialogTitle className="flex items-center gap-2">
                                    {detail.invoiceNumber}
                                    <Badge className={statusClass(detail.status)} variant="secondary">{detail.status.replace("_", " ")}</Badge>
                                </DialogTitle>
                                <DialogDescription>
                                    {detail.customerName} · {detail.date}{detail.dueDate ? ` · Due ${detail.dueDate}` : ""}{detail.referenceNumber ? ` · Ref: ${detail.referenceNumber}` : ""}
                                </DialogDescription>
                            </DialogHeader>

                            <table className="w-full text-sm">
                                <thead className="text-left text-xs uppercase text-muted-foreground">
                                    <tr><th className="py-1">Item</th><th className="text-right">Qty</th><th className="text-right">Rate</th><th className="text-right">Amount</th></tr>
                                </thead>
                                <tbody>
                                    {detail.lineItems.map((l: any, i: number) => (
                                        <tr key={i} className="border-t">
                                            <td className="py-1.5">{l.name}{l.taxName ? <span className="text-xs text-muted-foreground"> · {l.taxName}</span> : null}</td>
                                            <td className="text-right">{l.quantity}</td>
                                            <td className="text-right">{inr(l.rate)}</td>
                                            <td className="text-right">{inr(l.itemTotal)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            <div className="text-sm text-right space-y-0.5">
                                <div>Sub-total: {inr(detail.subTotal)}</div>
                                <div>Tax: {inr(detail.taxTotal)}</div>
                                {detail.shippingCharge ? <div>Shipping: {inr(detail.shippingCharge)}</div> : null}
                                {detail.adjustment ? <div>{detail.adjustmentLabel || "Adjustment"}: {inr(detail.adjustment)}</div> : null}
                                <div className="font-semibold">Total: {inr(detail.total)}</div>
                                <div className="text-amber-700 font-semibold">Balance due: {inr(detail.balance)}</div>
                            </div>

                            {detail.payments.length > 0 && (
                                <div className="text-sm border rounded-md p-2">
                                    <div className="font-medium mb-1">Payments</div>
                                    {detail.payments.map((p: any) => (
                                        <div key={p.paymentId} className="flex justify-between">
                                            <span>{p.date} · {p.mode}{p.reference ? ` · ${p.reference}` : ""}</span><span>{inr(p.amount)}</span>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {detail.balance > 0 && !isClosed && !isDraft && (
                                <div className="border rounded-md p-3 space-y-2">
                                    <div className="font-medium text-sm flex items-center gap-1"><IndianRupee className="h-4 w-4" /> Record payment</div>
                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                        <Input type="number" min="0" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} placeholder="Amount" />
                                        <Select value={payMode} onValueChange={setPayMode}>
                                            <SelectTrigger><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="cash">Cash</SelectItem><SelectItem value="check">Cheque</SelectItem>
                                                <SelectItem value="banktransfer">Bank transfer</SelectItem><SelectItem value="upi">UPI</SelectItem>
                                            </SelectContent>
                                        </Select>
                                        <Input value={payRef} onChange={(e) => setPayRef(e.target.value)} placeholder="Reference #" />
                                    </div>
                                    <Button size="sm" onClick={recordPayment} disabled={busy === "pay" || !(Number(payAmount) > 0)}>
                                        {busy === "pay" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Record payment
                                    </Button>
                                </div>
                            )}

                            <DialogFooter className="gap-2 sm:gap-2 flex-wrap">
                                <Button variant="outline" onClick={downloadPdf} disabled={busy === "pdf"}><Download className="h-4 w-4 mr-2" /> PDF</Button>
                                {!isClosed && <Button variant="outline" onClick={() => openEdit(detail)}><Pencil className="h-4 w-4 mr-2" /> Edit</Button>}
                                {!isClosed && (
                                    <Button variant="outline" onClick={sendInvoice} disabled={busy === "send"}>
                                        <Send className="h-4 w-4 mr-2" /> {isDraft ? "Send / mark sent" : "Email"}
                                    </Button>
                                )}
                                {!isClosed && !isDraft && detail.balance > 0 && (
                                    <Button variant="outline" onClick={remind} disabled={busy === "remind"}><Bell className="h-4 w-4 mr-2" /> Reminder</Button>
                                )}
                                {!isClosed && !isDraft && (
                                    <Button variant="outline" onClick={toDraft} disabled={busy === "draft"}><Undo2 className="h-4 w-4 mr-2" /> To draft</Button>
                                )}
                                {isDraft && (
                                    <Can module="invoices" action="delete">
                                        <Button variant="destructive" onClick={deleteInvoice} disabled={busy === "delete"}><Trash2 className="h-4 w-4 mr-2" /> Delete</Button>
                                    </Can>
                                )}
                                {!isClosed && !isDraft && (
                                    <Can module="invoices" action="delete">
                                        <Button variant="destructive" onClick={voidInvoice} disabled={busy === "void"}><Ban className="h-4 w-4 mr-2" /> Void</Button>
                                    </Can>
                                )}
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </Layout>
    );
}