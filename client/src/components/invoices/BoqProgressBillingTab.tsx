import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Building2,
  Calculator,
  Check,
  CheckCircle2,
  ChevronDown,
  CloudUpload,
  Copy,
  Download,
  Eye,
  FileText,
  FolderKanban,
  Loader2,
  Pencil,
  Percent,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { Can } from "@/lib/access";

interface BoqProgressBillingTabProps {
  onOpenZohoInvoice?: (zohoInvoiceId: string) => void;
}

const inr = (n: number) =>
  `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);

type WorksheetLine = {
  boqItemId: string;
  sNo: number;
  selected: boolean;
  itemName: string;
  description: string;
  category: string;
  hsn: string;
  unit: string;
  boqQty: number;
  boqRate: number;
  boqAmount: number;
  siteProgressPct: number | null;
  siteMatchedBy: string;
  prevBilledPct: number;
  prevBilledQty: number;
  prevBilledAmount: number;
  pushedBilledAmount: number;
  otherDraftAmount: number;
  remainingQty: number;
  remainingAmount: number;
  remainingPct: number;
  suggestedPct: number;
  billPct: string;
  quantity: string;
  rate: string;
};

export function BoqProgressBillingTab({ onOpenZohoInvoice }: BoqProgressBillingTabProps) {
  const { toast } = useToast();

  // Projects & drafts lists
  const [projects, setProjects] = useState<any[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [projectSearch, setProjectSearch] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedVersionId, setSelectedVersionId] = useState("");

  // Workspace payload for selected project
  const [workspace, setWorkspace] = useState<any | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);

  // All local drafts list
  const [drafts, setDrafts] = useState<any[]>([]);
  const [loadingDrafts, setLoadingDrafts] = useState(false);
  const [draftScopeFilter, setDraftScopeFilter] = useState<"project" | "all">("all");

  // Active worksheet state (New Draft or Editing Local Draft)
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [title, setTitle] = useState("RA Bill #1");
  const [customerName, setCustomerName] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(today());
  const [paymentTerms, setPaymentTerms] = useState("30");
  const [gstPct, setGstPct] = useState("18");
  const [billingBasis, setBillingBasis] = useState<"site_progress" | "milestone" | "custom">("site_progress");
  const [notes, setNotes] = useState("");
  const [terms, setTerms] = useState("");
  const [globalPctInput, setGlobalPctInput] = useState("25");
  const [searchLines, setSearchLines] = useState("");
  const [lines, setLines] = useState<WorksheetLine[]>([]);
  const [savingDraft, setSavingDraft] = useState(false);

  // Optional Zoho Customer Search (only when user searches or prepares Send to Zoho Books)
  const [zCustQuery, setZCustQuery] = useState("");
  const [zCustResults, setZCustResults] = useState<any[]>([]);
  const [zTaxes, setZTaxes] = useState<{ id: string; name: string; percentage: number }[]>([]);
  const custSearchTimer = useRef<any>(null);

  // Preview Modal
  const [previewDraft, setPreviewDraft] = useState<any | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);

  // Explicit "Send to Zoho Books" Confirmation Modal
  const [pushTarget, setPushTarget] = useState<any | null>(null);
  const [pushCustId, setPushCustId] = useState("");
  const [pushCustName, setPushCustName] = useState("");
  const [pushTaxId, setPushTaxId] = useState("");
  const [pushMarkSent, setPushMarkSent] = useState(false);
  const [pushing, setPushing] = useState(false);

  const loadProjects = useCallback(async () => {
    setLoadingProjects(true);
    try {
      const res = await apiFetch("/api/boq-customer-invoices/projects");
      const d = await res.json().catch(() => ({}));
      if (res.ok) setProjects(d.projects || []);
    } finally {
      setLoadingProjects(false);
    }
  }, []);

  const loadDrafts = useCallback(async () => {
    setLoadingDrafts(true);
    try {
      const res = await apiFetch("/api/boq-customer-invoices/drafts");
      const d = await res.json().catch(() => ({}));
      if (res.ok) setDrafts(d.drafts || []);
    } finally {
      setLoadingDrafts(false);
    }
  }, []);

  useEffect(() => {
    loadProjects();
    loadDrafts();
  }, [loadProjects, loadDrafts]);

  const seedWorksheetFromWorkspace = useCallback((ws: any, savedForm?: any) => {
    const savedLinesById = new Map<string, any>();
    if (savedForm && Array.isArray(savedForm.lineItems)) {
      for (const sl of savedForm.lineItems) {
        if (sl.boqItemId) savedLinesById.set(String(sl.boqItemId), sl);
      }
    }

    const wsItems: any[] = ws.items || [];
    const nextLines: WorksheetLine[] = wsItems.map((it) => {
      const saved = savedLinesById.get(it.boqItemId);
      const hasSite = it.siteProgressPct !== null && it.suggestedPct > 0;
      const defaultPct = saved
        ? Number(saved.billPct || 0)
        : hasSite
        ? it.suggestedPct
        : 0;
      const defaultQty = saved
        ? Number(saved.quantity || 0)
        : round2((it.boqQty * defaultPct) / 100);
      const defaultRate = saved ? Number(saved.rate ?? it.boqRate) : it.boqRate;

      return {
        boqItemId: it.boqItemId,
        sNo: it.sNo,
        selected: saved ? Number(saved.quantity || 0) > 0 : defaultPct > 0,
        itemName: it.itemName,
        description: saved?.description || it.description || it.itemName,
        category: it.category || "",
        hsn: saved?.hsn || it.hsnSac || "",
        unit: it.unit || "Nos",
        boqQty: it.boqQty,
        boqRate: it.boqRate,
        boqAmount: it.boqAmount,
        siteProgressPct: it.siteProgressPct,
        siteMatchedBy: it.siteMatchedBy,
        prevBilledPct: it.prevBilledPct,
        prevBilledQty: it.prevBilledQty,
        prevBilledAmount: it.prevBilledAmount,
        pushedBilledAmount: it.pushedBilledAmount,
        otherDraftAmount: it.otherDraftAmount,
        remainingQty: it.remainingQty,
        remainingAmount: it.remainingAmount,
        remainingPct: it.remainingPct,
        suggestedPct: it.suggestedPct,
        billPct: defaultPct > 0 ? String(defaultPct) : "0",
        quantity: defaultQty > 0 ? String(defaultQty) : "0",
        rate: String(defaultRate),
      };
    });

    setLines(nextLines);
  }, []);

  const loadWorkspace = async (
    projectId: string,
    opts?: { versionId?: string; excludeDraftId?: string; savedDraft?: any }
  ) => {
    if (!projectId) return;
    setSelectedProjectId(projectId);
    if (opts?.versionId !== undefined) setSelectedVersionId(opts.versionId);
    setLoadingWorkspace(true);
    try {
      const qs = new URLSearchParams();
      if (opts?.versionId) qs.set("versionId", opts.versionId);
      if (opts?.excludeDraftId) qs.set("excludeDraftId", opts.excludeDraftId);

      const res = await apiFetch(
        `/api/boq-customer-invoices/projects/${encodeURIComponent(projectId)}/workspace?${qs.toString()}`
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(d?.message || "Could not load BOQ billing workspace");
      }
      setWorkspace(d);
      setSelectedVersionId(d.version?.id || "");

      if (opts?.savedDraft) {
        const sd = opts.savedDraft;
        const sf = sd.form || {};
        const bb = sf.boqBilling || {};
        setEditingDraftId(sd.id);
        setTitle(sd.title || bb.title || "Customer Progress Invoice");
        setCustomerName(sd.customerName || d.project?.client || "");
        setCustomerId(sd.customerId || "");
        setInvoiceDate(sd.invoiceDate || today());
        setPaymentTerms(sf.paymentTerms || "30");
        setGstPct(String(bb.gstPct ?? 18));
        setBillingBasis(bb.billingBasis || "site_progress");
        setNotes(sf.notes || "");
        setTerms(sf.terms || "");
        seedWorksheetFromWorkspace(d, sf);
      } else {
        const nextRaNum = (d.existingDrafts?.length || 0) + 1;
        setEditingDraftId(null);
        setTitle(`RA Bill #${nextRaNum}`);
        setCustomerName(d.project?.client || "");
        setCustomerId("");
        setInvoiceDate(today());
        setPaymentTerms("30");
        setGstPct("18");
        setBillingBasis(d.siteReports?.matchedItemCount > 0 ? "site_progress" : "custom");
        setNotes(`BOQ Progress Billing for ${d.project?.projectName || ""}`);
        setTerms("");
        seedWorksheetFromWorkspace(d);
      }
    } catch (e: any) {
      toast({
        title: "Failed to load project BOQ",
        description: e?.message || "Error",
        variant: "destructive",
      });
    } finally {
      setLoadingWorkspace(false);
    }
  };

  // Live Line Mutations
  const updateLinePct = (boqItemId: string, pctStr: string) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.boqItemId !== boqItemId) return l;
        const pct = Math.max(0, Number(pctStr) || 0);
        const qty = round2((l.boqQty * pct) / 100);
        return {
          ...l,
          billPct: pctStr,
          quantity: String(qty),
          selected: qty > 0,
        };
      })
    );
  };

  const updateLineQty = (boqItemId: string, qtyStr: string) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.boqItemId !== boqItemId) return l;
        const qty = Math.max(0, Number(qtyStr) || 0);
        const pct = l.boqQty > 0 ? round2((qty / l.boqQty) * 100) : 0;
        return {
          ...l,
          quantity: qtyStr,
          billPct: String(pct),
          selected: qty > 0,
        };
      })
    );
  };

  const updateLineField = (boqItemId: string, patch: Partial<WorksheetLine>) => {
    setLines((prev) => prev.map((l) => (l.boqItemId === boqItemId ? { ...l, ...patch } : l)));
  };

  const applySiteReportProgress = () => {
    const anySuggested = lines.some((l) => l.suggestedPct > 0);
    if (!anySuggested) {
      toast({
        title: "No remaining site-report progress found",
        description: "Site report tasks either have 0% remaining progress or are not recorded for these BOQ items yet. You can enter billing % or Qty manually.",
      });
      return;
    }
    setBillingBasis("site_progress");
    setLines((prev) =>
      prev.map((l) => {
        const pct = l.suggestedPct;
        const qty = round2((l.boqQty * pct) / 100);
        return {
          ...l,
          billPct: String(pct),
          quantity: String(qty),
          selected: qty > 0,
        };
      })
    );
    toast({ title: "Applied Site Report Progress", description: "Suggested unbilled quantities filled from latest site report %." });
  };

  const applyPercentageAll = (mode: "percent" | "remaining", pctVal?: number) => {
    setBillingBasis(mode === "remaining" ? "milestone" : "custom");
    setLines((prev) =>
      prev.map((l) => {
        const targetPct =
          mode === "remaining"
            ? l.remainingPct
            : Math.min(l.remainingPct, Math.max(0, Number(pctVal) || 0));
        const qty = round2((l.boqQty * targetPct) / 100);
        return {
          ...l,
          billPct: String(targetPct),
          quantity: String(qty),
          selected: qty > 0,
        };
      })
    );
  };

  const clearAllLines = () => {
    setLines((prev) => prev.map((l) => ({ ...l, selected: false, billPct: "0", quantity: "0" })));
  };

  // Worksheet Totals
  const worksheetSummary = useMemo(() => {
    const boqContractTotal = round2(lines.reduce((s, l) => s + l.boqAmount, 0));
    const prevBilledTotal = round2(lines.reduce((s, l) => s + l.prevBilledAmount, 0));
    const currentSubTotal = round2(
      lines
        .filter((l) => l.selected && (Number(l.quantity) || 0) > 0)
        .reduce((s, l) => s + round2((Number(l.quantity) || 0) * (Number(l.rate) || 0)), 0)
    );
    const gstRate = Math.max(0, Number(gstPct) || 0);
    const currentGstTotal = round2((currentSubTotal * gstRate) / 100);
    const currentGrandTotal = round2(currentSubTotal + currentGstTotal);
    const remainingAfter = Math.max(0, round2(boqContractTotal - prevBilledTotal - currentSubTotal));
    return {
      boqContractTotal,
      prevBilledTotal,
      currentSubTotal,
      currentGstTotal,
      currentGrandTotal,
      remainingAfter,
      selectedCount: lines.filter((l) => l.selected && (Number(l.quantity) || 0) > 0).length,
    };
  }, [lines, gstPct]);

  const filteredLines = useMemo(() => {
    const q = searchLines.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter(
      (l) =>
        l.itemName.toLowerCase().includes(q) ||
        l.description.toLowerCase().includes(q) ||
        l.hsn.toLowerCase().includes(q) ||
        l.category.toLowerCase().includes(q)
    );
  }, [lines, searchLines]);

  const handleSaveDraft = async (): Promise<any | null> => {
    if (!workspace?.project) return null;
    if (!customerName.trim()) {
      toast({ title: "Customer Name required", description: "Enter a customer / client name.", variant: "destructive" });
      return null;
    }
    const activeItems = lines
      .filter((l) => l.selected && (Number(l.quantity) || 0) > 0)
      .map((l) => ({
        boqItemId: l.boqItemId,
        name: l.itemName,
        description: l.description,
        unit: l.unit,
        hsn: l.hsn,
        boqQty: l.boqQty,
        boqRate: l.boqRate,
        boqAmount: l.boqAmount,
        siteProgressPct: l.siteProgressPct,
        prevBilledPct: l.prevBilledPct,
        prevBilledQty: l.prevBilledQty,
        prevBilledAmount: l.prevBilledAmount,
        billPct: Number(l.billPct) || 0,
        quantity: Number(l.quantity) || 0,
        rate: Number(l.rate) || 0,
      }));

    if (activeItems.length === 0) {
      toast({
        title: "No billable items selected",
        description: "Select at least one BOQ item with Current Qty > 0 (or click Apply %).",
        variant: "destructive",
      });
      return null;
    }

    setSavingDraft(true);
    try {
      const versionLabel = workspace.version
        ? `${String(workspace.version.type || "").toUpperCase()} v${workspace.version.versionNumber}${workspace.version.isLastFinal ? " Final" : ""}`
        : "";
      const payload = {
        projectId: workspace.project.projectId,
        projectName: workspace.project.projectName,
        versionId: workspace.version?.id || "",
        versionLabel,
        title: title.trim() || "Customer Progress Invoice",
        billingBasis,
        customerId: customerId || "",
        customerName: customerName.trim(),
        invoiceDate,
        paymentTerms,
        gstPct: Number(gstPct) || 0,
        notes,
        terms,
        contractTotal: worksheetSummary.boqContractTotal,
        prevBilledTotal: worksheetSummary.prevBilledTotal,
        lineItems: activeItems,
      };

      const url = editingDraftId
        ? `/api/boq-customer-invoices/drafts/${encodeURIComponent(editingDraftId)}`
        : "/api/boq-customer-invoices/drafts";
      const res = await apiFetch(url, {
        method: editingDraftId ? "PUT" : "POST",
        body: JSON.stringify(payload),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Failed to save draft");

      toast({
        title: editingDraftId ? "Invoice Draft Updated" : "Invoice Draft Saved in BOQ",
        description: "Saved inside BOQ software only. Nothing was sent to Zoho Books.",
      });
      setEditingDraftId(d.draft.id);
      await Promise.all([loadDrafts(), loadProjects()]);
      return d.draft;
    } catch (e: any) {
      toast({ title: "Save failed", description: e?.message || "Error", variant: "destructive" });
      return null;
    } finally {
      setSavingDraft(false);
    }
  };

  // Search Zoho Customers on-demand (optional)
  const searchZohoCustomers = (q: string) => {
    setZCustQuery(q);
    clearTimeout(custSearchTimer.current);
    if (q.trim().length < 2) {
      setZCustResults([]);
      return;
    }
    custSearchTimer.current = setTimeout(async () => {
      try {
        const res = await apiFetch(`/api/zoho-books/invoice-customers/search?q=${encodeURIComponent(q.trim())}`);
        const d = await res.json().catch(() => ({}));
        if (res.ok) setZCustResults(d.customers || []);
      } catch {
        setZCustResults([]);
      }
    }, 350);
  };

  const openEditSavedDraft = async (draftId: string) => {
    try {
      const res = await apiFetch(`/api/boq-customer-invoices/drafts/${encodeURIComponent(draftId)}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Failed to open draft");
      await loadWorkspace(d.projectId, {
        versionId: d.versionId || undefined,
        excludeDraftId: d.id,
        savedDraft: d,
      });
      toast({ title: "Loaded Draft for Editing", description: d.title });
    } catch (e: any) {
      toast({ title: "Could not open draft", description: e?.message || "Error", variant: "destructive" });
    }
  };

  const openPreviewDraft = async (draftId: string) => {
    setPreviewLoading(true);
    setPreviewDraft(null);
    try {
      const res = await apiFetch(`/api/boq-customer-invoices/drafts/${encodeURIComponent(draftId)}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Failed to load draft");
      setPreviewDraft(d);
    } catch (e: any) {
      toast({ title: "Preview failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleDuplicateDraft = async (draftId: string) => {
    try {
      const res = await apiFetch(`/api/boq-customer-invoices/drafts/${encodeURIComponent(draftId)}/duplicate`, {
        method: "POST",
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Failed to duplicate");
      toast({ title: "Draft Duplicated", description: `Created "${d.draft?.title}" in BOQ.` });
      loadDrafts();
      loadProjects();
    } catch (e: any) {
      toast({ title: "Duplicate failed", description: e?.message || "Error", variant: "destructive" });
    }
  };

  const handleDeleteDraft = async (draft: any) => {
    if (!window.confirm(`Delete local draft "${draft.title}" for ${draft.customerName}?`)) return;
    try {
      const res = await apiFetch(`/api/boq-customer-invoices/drafts/${encodeURIComponent(draft.id)}`, {
        method: "DELETE",
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Delete failed");
      toast({ title: "Draft Deleted" });
      if (editingDraftId === draft.id) setEditingDraftId(null);
      loadDrafts();
      loadProjects();
      if (selectedProjectId) loadWorkspace(selectedProjectId);
    } catch (e: any) {
      toast({ title: "Delete failed", description: e?.message || "Error", variant: "destructive" });
    }
  };

  const handleDownloadDraftPdf = async (draftId: string, label: string) => {
    setDownloadingPdfId(draftId);
    try {
      const res = await apiFetch(`/api/boq-customer-invoices/drafts/${encodeURIComponent(draftId)}/pdf`);
      if (!res.ok) throw new Error("Failed to render PDF");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${label.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e: any) {
      toast({ title: "PDF export failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setDownloadingPdfId(null);
    }
  };

  // Explicit "Send to Zoho Books" dialog trigger (NEVER automatic)
  const openSendToZohoModal = async (draft: any) => {
    setPushTarget(draft);
    setPushCustId(draft.customerId || "");
    setPushCustName(draft.customerName || "");
    setPushTaxId("");
    setPushMarkSent(false);
    setZCustQuery(draft.customerName || "");
    setZCustResults([]);
    // Only fetch Zoho taxes & customer suggestions when user explicitly clicks "Send to Zoho Books"
    try {
      const [taxRes, custRes] = await Promise.all([
        apiFetch("/api/zoho-books/invoice-taxes").catch(() => null),
        draft.customerName
          ? apiFetch(`/api/zoho-books/invoice-customers/search?q=${encodeURIComponent(draft.customerName.slice(0, 40))}`).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (taxRes?.ok) {
        const td = await taxRes.json();
        const taxList: any[] = td.taxes || [];
        setZTaxes(taxList);
        const targetPct = Number(draft.gstPct || 18);
        const matchedTax = taxList.find((t) => Math.abs(Number(t.percentage) - targetPct) < 0.01);
        if (matchedTax) setPushTaxId(matchedTax.id);
      }
      if (custRes?.ok) {
        const cd = await custRes.json();
        setZCustResults(cd.customers || []);
      }
    } catch {
      // optional lookups
    }
  };

  const confirmSendToZoho = async () => {
    if (!pushTarget) return;
    if (!pushCustId.trim()) {
      toast({
        title: "Select a Zoho Books Customer",
        description: "Pick the customer account in Zoho Books that should receive this invoice.",
        variant: "destructive",
      });
      return;
    }
    setPushing(true);
    try {
      const res = await apiFetch(
        `/api/boq-customer-invoices/drafts/${encodeURIComponent(pushTarget.id)}/send-to-zoho`,
        {
          method: "POST",
          body: JSON.stringify({
            customerId: pushCustId,
            customerName: pushCustName,
            taxId: pushTaxId || undefined,
            markAsSent: pushMarkSent,
          }),
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.message || "Zoho Books rejected the invoice");
      toast({
        title: "Sent to Zoho Books",
        description: `Created customer invoice ${d.zohoInvoiceNumber || d.zohoInvoiceId} (${d.markedAsSent ? "Sent" : "Draft in Zoho"}).`,
      });
      setPushTarget(null);
      await Promise.all([loadDrafts(), loadProjects()]);
      if (selectedProjectId) loadWorkspace(selectedProjectId);
    } catch (e: any) {
      toast({ title: "Send to Zoho failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setPushing(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.projectName.toLowerCase().includes(q) ||
        p.client.toLowerCase().includes(q)
    );
  }, [projects, projectSearch]);

  const displayedDrafts = useMemo(() => {
    if (draftScopeFilter === "project" && selectedProjectId) {
      return drafts.filter((d) => d.projectId === selectedProjectId);
    }
    return drafts;
  }, [drafts, draftScopeFilter, selectedProjectId]);

  const activeProjObj = projects.find((p) => p.projectId === selectedProjectId);

  return (
    <div className="space-y-6">
      {/* Project Picker & Intro Banner */}
      <Card className="border shadow-none">
        <CardHeader className="p-4 pb-3 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <Calculator className="h-4 w-4 text-indigo-600" />
              Customer Sales Invoice Automation (From Finalized BOQ &amp; Site Progress)
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Select a BOQ project to generate customer invoice drafts from finalized BOQ items and site-report progress. All drafts stay inside BOQ software until you manually click <strong>Send to Zoho Books</strong>.
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs gap-1.5 shrink-0"
            onClick={() => { loadProjects(); loadDrafts(); }}
            disabled={loadingProjects}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingProjects ? "animate-spin" : ""}`} />
            Refresh Projects
          </Button>
        </CardHeader>
        <CardContent className="p-4">
          <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-end">
            <div className="flex-1 max-w-xl space-y-1">
              <Label className="text-xs font-semibold">BOQ Project</Label>
              <Popover open={projectPickerOpen} onOpenChange={setProjectPickerOpen}>
                <PopoverTrigger asChild>
                  <Button variant="outline" className="w-full justify-between h-9 text-xs font-normal cursor-pointer">
                    <span className="truncate">
                      {activeProjObj
                        ? `${activeProjObj.projectName}${activeProjObj.client ? ` — ${activeProjObj.client}` : ""}`
                        : `Select a BOQ project (${projects.length} projects)...`}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0 ml-2" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[480px] max-w-[92vw] p-2" align="start">
                  <div className="space-y-2">
                    <div className="relative">
                      <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                      <Input
                        placeholder="Search BOQ project or client name..."
                        value={projectSearch}
                        onChange={(e) => setProjectSearch(e.target.value)}
                        className="h-8 pl-8 text-xs"
                        autoFocus
                      />
                    </div>
                    <div className="max-h-72 overflow-y-auto space-y-0.5 text-xs pr-1">
                      {filteredProjects.map((p) => (
                        <button
                          key={p.projectId}
                          type="button"
                          onClick={() => {
                            setProjectPickerOpen(false);
                            loadWorkspace(p.projectId);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded text-left cursor-pointer ${
                            selectedProjectId === p.projectId ? "bg-indigo-50 text-indigo-700 font-semibold" : "hover:bg-muted"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">{p.projectName}</div>
                            <div className="text-[10px] text-muted-foreground flex flex-wrap gap-2">
                              <span>Client: {p.client || "—"}</span>
                              {p.versionId && (
                                <span className={p.hasFinalizedVersion ? "text-emerald-700 font-medium" : ""}>
                                  • {String(p.versionType || "").toUpperCase()} v{p.versionNumber}
                                  {p.hasFinalizedVersion ? " (Final)" : ""}
                                </span>
                              )}
                              {p.siteReportCount > 0 && (
                                <span>• {p.siteReportCount} Site Report(s)</span>
                              )}
                            </div>
                          </div>
                          <div className="shrink-0 flex items-center gap-1">
                            {p.hasFinalizedVersion && (
                              <Badge variant="outline" className="text-[9px] px-1.5 py-0 bg-emerald-50 text-emerald-700 border-emerald-200">
                                Final
                              </Badge>
                            )}
                            {selectedProjectId === p.projectId && <Check className="h-3.5 w-3.5" />}
                          </div>
                        </button>
                      ))}
                      {filteredProjects.length === 0 && (
                        <div className="py-4 text-center text-muted-foreground">No matching BOQ projects found.</div>
                      )}
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            {workspace?.availableVersions?.length > 1 && (
              <div className="w-full md:w-56 space-y-1">
                <Label className="text-xs font-semibold">BOQ / BOM Version</Label>
                <Select
                  value={selectedVersionId}
                  onValueChange={(v) => loadWorkspace(selectedProjectId, { versionId: v, excludeDraftId: editingDraftId || undefined })}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspace.availableVersions.map((v: any) => (
                      <SelectItem key={v.id} value={v.id} className="text-xs">
                        {String(v.type).toUpperCase()} v{v.versionNumber} {v.isLastFinal ? "(Final)" : `(${v.status})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {loadingWorkspace && (
        <div className="border rounded-lg py-16 flex flex-col items-center gap-2 bg-card">
          <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
          <p className="text-xs text-muted-foreground">Loading finalized BOQ items, site report progress, and billing history...</p>
        </div>
      )}

      {/* Active Project Billing Workspace */}
      {workspace && !loadingWorkspace && (
        <>
          {/* Contract & Site Report KPI Summary */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <Card className="border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Finalized BOQ Value</div>
                <div className="text-lg font-bold mt-1">{inr(worksheetSummary.boqContractTotal)}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  {workspace.version
                    ? `${String(workspace.version.type).toUpperCase()} v${workspace.version.versionNumber}${workspace.version.isLastFinal ? " (Final)" : ""}`
                    : "No version"} • {lines.length} items
                </div>
              </CardContent>
            </Card>
            <Card className="border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Site Report Progress</div>
                <div className="text-lg font-bold text-indigo-700 mt-1">
                  {workspace.siteReports?.weightedProgressPct !== null
                    ? `${workspace.siteReports.weightedProgressPct}%`
                    : `${workspace.siteReports?.count || 0} report(s)`}
                </div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  {workspace.siteReports?.matchedItemCount > 0
                    ? `${workspace.siteReports.matchedItemCount} BOQ item(s) matched`
                    : "No item-level site tasks recorded"}
                </div>
              </CardContent>
            </Card>
            <Card className="border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Previously Billed</div>
                <div className="text-lg font-bold mt-1">{inr(worksheetSummary.prevBilledTotal)}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  Pushed: {inr(workspace.totals?.prevPushedTotal)} • Drafts: {inr(workspace.totals?.prevDraftsTotal)}
                </div>
              </CardContent>
            </Card>
            <Card className="border border-indigo-200 bg-indigo-50/30 shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-indigo-800">Current Invoice Draft</div>
                <div className="text-lg font-bold text-indigo-700 mt-1">{inr(worksheetSummary.currentGrandTotal)}</div>
                <div className="text-[10px] text-indigo-700/80 mt-0.5">
                  Taxable {inr(worksheetSummary.currentSubTotal)} + GST {inr(worksheetSummary.currentGstTotal)}
                </div>
              </CardContent>
            </Card>
            <Card className="border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Remaining Balance</div>
                <div className="text-lg font-bold text-emerald-700 mt-1">{inr(worksheetSummary.remainingAfter)}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  Unbilled contract balance after this draft
                </div>
              </CardContent>
            </Card>
          </div>

          {!workspace.version?.isLastFinal && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              <span>
                Note: This project does not have a version marked as <strong>Final</strong> (`is_last_final`) yet. Currently showing{" "}
                {workspace.version ? `${String(workspace.version.type).toUpperCase()} v${workspace.version.versionNumber} (${workspace.version.status})` : "no items"}.
              </span>
            </div>
          )}

          {/* Invoice Draft Metadata & Quick Progress Tools */}
          <Card className="border shadow-none">
            <CardHeader className="p-4 pb-3 border-b flex flex-wrap flex-row items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CardTitle className="text-sm font-bold">
                  {editingDraftId ? `Editing BOQ Draft: ${title}` : "Generate Customer Invoice Draft"}
                </CardTitle>
                {editingDraftId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    onClick={() => loadWorkspace(selectedProjectId)}
                  >
                    + New Draft Instead
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {editingDraftId && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs gap-1.5"
                    onClick={() => openPreviewDraft(editingDraftId)}
                  >
                    <Eye className="h-3.5 w-3.5" />
                    Preview
                  </Button>
                )}
                <Can module="invoices" action={editingDraftId ? "edit" : "create"}>
                  <Button
                    size="sm"
                    className="h-8 text-xs gap-1.5 font-semibold"
                    disabled={savingDraft || worksheetSummary.selectedCount === 0}
                    onClick={() => handleSaveDraft()}
                  >
                    {savingDraft ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    {editingDraftId ? "Update BOQ Draft" : "Save Draft in BOQ"}
                  </Button>
                </Can>
              </div>
            </CardHeader>
            <CardContent className="p-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Invoice Draft Title / RA # *</Label>
                  <Input value={title} onChange={(e) => setTitle(e.target.value)} className="h-8 text-xs" placeholder="RA Bill #1" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Customer / Client Name *</Label>
                  <Input value={customerName} onChange={(e) => setCustomerName(e.target.value)} className="h-8 text-xs" placeholder="Customer name" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Invoice Date</Label>
                  <Input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="h-8 text-xs" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Payment Terms (Days)</Label>
                  <Select value={paymentTerms} onValueChange={setPaymentTerms}>
                    <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">Due on Receipt</SelectItem>
                      <SelectItem value="15">Net 15</SelectItem>
                      <SelectItem value="30">Net 30</SelectItem>
                      <SelectItem value="45">Net 45</SelectItem>
                      <SelectItem value="60">Net 60</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">GST Rate (%)</Label>
                  <Select value={gstPct} onValueChange={setGstPct}>
                    <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">0% (Exempt / Zero)</SelectItem>
                      <SelectItem value="5">5% GST</SelectItem>
                      <SelectItem value="12">12% GST</SelectItem>
                      <SelectItem value="18">18% GST</SelectItem>
                      <SelectItem value="28">28% GST</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* Quick Progress Actions Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border rounded-md p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-muted-foreground mr-1">Auto-Fill Billing Progress:</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs gap-1 bg-white"
                    onClick={applySiteReportProgress}
                  >
                    <Sparkles className="h-3 w-3 text-indigo-600" />
                    Apply Site Report %
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs bg-white"
                    onClick={() => applyPercentageAll("remaining")}
                  >
                    Fill 100% Remaining
                  </Button>
                  <div className="inline-flex items-center gap-1 ml-1">
                    <Input
                      type="number"
                      min="0"
                      max="100"
                      value={globalPctInput}
                      onChange={(e) => setGlobalPctInput(e.target.value)}
                      className="h-7 w-16 text-xs bg-white"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs bg-white"
                      onClick={() => applyPercentageAll("percent", Number(globalPctInput))}
                    >
                      <Percent className="h-3 w-3 mr-1" /> Apply % All
                    </Button>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs text-muted-foreground"
                    onClick={clearAllLines}
                  >
                    Clear
                  </Button>
                </div>
                <div className="relative w-56">
                  <Search className="h-3.5 w-3.5 absolute left-2.5 top-2 text-muted-foreground" />
                  <Input
                    placeholder="Filter BOQ items..."
                    value={searchLines}
                    onChange={(e) => setSearchLines(e.target.value)}
                    className="h-7 pl-8 text-xs bg-white"
                  />
                </div>
              </div>

              {/* Editable Finalized BOQ Billing Table */}
              <div className="border rounded-md overflow-x-auto">
                <Table>
                  <TableHeader className="bg-muted/40">
                    <TableRow>
                      <TableHead className="text-[11px] w-9 text-center">Bill</TableHead>
                      <TableHead className="text-[11px] min-w-[210px]">BOQ Item &amp; Description</TableHead>
                      <TableHead className="text-[11px]">HSN/SAC</TableHead>
                      <TableHead className="text-[11px] text-right">BOQ Qty</TableHead>
                      <TableHead className="text-[11px] text-right">BOQ Rate</TableHead>
                      <TableHead className="text-[11px] text-right">BOQ Total</TableHead>
                      <TableHead className="text-[11px] text-right">Site %</TableHead>
                      <TableHead className="text-[11px] text-right">Prev Billed</TableHead>
                      <TableHead className="text-[11px] text-right w-24">Curr %</TableHead>
                      <TableHead className="text-[11px] text-right w-24">Curr Qty</TableHead>
                      <TableHead className="text-[11px] text-right w-28">Bill Rate</TableHead>
                      <TableHead className="text-[11px] text-right">Current Amt</TableHead>
                      <TableHead className="text-[11px] text-right">Remaining</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredLines.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={13} className="text-center py-8 text-xs text-muted-foreground">
                          No BOQ items available in this version.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredLines.map((l) => {
                        const currAmt = l.selected ? round2((Number(l.quantity) || 0) * (Number(l.rate) || 0)) : 0;
                        const remAfter = Math.max(0, round2(l.boqAmount - l.prevBilledAmount - currAmt));
                        const exceedsRemaining = l.selected && currAmt > l.remainingAmount + 1;
                        return (
                          <TableRow key={l.boqItemId} className={`text-xs ${l.selected ? "bg-indigo-50/20" : ""}`}>
                            <TableCell className="text-center">
                              <input
                                type="checkbox"
                                checked={l.selected}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  if (checked && (Number(l.quantity) || 0) <= 0) {
                                    const fallbackPct = l.suggestedPct > 0 ? l.suggestedPct : l.remainingPct;
                                    updateLinePct(l.boqItemId, String(fallbackPct));
                                  } else {
                                    updateLineField(l.boqItemId, { selected: checked });
                                  }
                                }}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="font-medium text-foreground">{l.itemName}</div>
                              <div className="text-[10px] text-muted-foreground line-clamp-2" title={l.description}>
                                {l.description}
                              </div>
                            </TableCell>
                            <TableCell className="text-[11px] text-muted-foreground">{l.hsn || "—"}</TableCell>
                            <TableCell className="text-right tabular-nums whitespace-nowrap">
                              {l.boqQty} {l.unit}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{inr(l.boqRate)}</TableCell>
                            <TableCell className="text-right tabular-nums font-medium">{inr(l.boqAmount)}</TableCell>
                            <TableCell className="text-right tabular-nums">
                              {l.siteProgressPct !== null ? (
                                <Badge variant="outline" className="text-[10px] bg-indigo-50 text-indigo-700 border-indigo-200">
                                  {l.siteProgressPct}%
                                </Badge>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              <div>{inr(l.prevBilledAmount)}</div>
                              <div className="text-[10px] text-muted-foreground">{l.prevBilledPct}%</div>
                            </TableCell>
                            <TableCell className="text-right">
                              <Input
                                type="number"
                                min="0"
                                step="0.01"
                                value={l.billPct}
                                onChange={(e) => updateLinePct(l.boqItemId, e.target.value)}
                                className="h-7 text-xs text-right px-1.5"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <Input
                                type="number"
                                min="0"
                                step="0.01"
                                value={l.quantity}
                                onChange={(e) => updateLineQty(l.boqItemId, e.target.value)}
                                className="h-7 text-xs text-right px-1.5"
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              <Input
                                type="number"
                                min="0"
                                step="0.01"
                                value={l.rate}
                                onChange={(e) => updateLineField(l.boqItemId, { rate: e.target.value })}
                                className="h-7 text-xs text-right px-1.5"
                              />
                            </TableCell>
                            <TableCell className={`text-right tabular-nums font-semibold ${exceedsRemaining ? "text-rose-700" : ""}`}>
                              {inr(currAmt)}
                              {exceedsRemaining && (
                                <div className="text-[9px] text-rose-600">Exceeds rem.</div>
                              )}
                            </TableCell>
                            <TableCell className="text-right tabular-nums text-emerald-700">
                              {inr(remAfter)}
                            </TableCell>
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Notes & Terms */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Invoice Notes</Label>
                  <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Internal or customer invoice notes..." className="text-xs" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold">Payment Terms &amp; Conditions</Label>
                  <Textarea rows={2} value={terms} onChange={(e) => setTerms(e.target.value)} placeholder="Payment terms, bank instructions..." className="text-xs" />
                </div>
              </div>
            </CardContent>
          </Card>
        </>
      )}

      {/* Saved Local Customer Invoice Drafts (100% Managed Inside BOQ) */}
      <Card className="border shadow-none overflow-hidden">
        <CardHeader className="p-4 pb-3 border-b flex flex-wrap flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <FileText className="h-4 w-4 text-indigo-600" />
              Saved Customer Invoice Drafts (BOQ Storage)
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Preview, edit, download PDF, duplicate, or delete drafts locally. Nothing goes to Zoho Books unless you explicitly click <strong>Send to Zoho Books</strong>.
            </p>
          </div>
          {selectedProjectId && (
            <div className="inline-flex rounded-md border overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setDraftScopeFilter("project")}
                className={`px-2.5 py-1 cursor-pointer ${draftScopeFilter === "project" ? "bg-indigo-600 text-white font-semibold" : "bg-background hover:bg-muted"}`}
              >
                Current Project
              </button>
              <button
                type="button"
                onClick={() => setDraftScopeFilter("all")}
                className={`px-2.5 py-1 border-l cursor-pointer ${draftScopeFilter === "all" ? "bg-indigo-600 text-white font-semibold" : "bg-background hover:bg-muted"}`}
              >
                All Projects ({drafts.length})
              </button>
            </div>
          )}
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/30">
              <TableRow>
                <TableHead className="text-xs">Title / RA #</TableHead>
                <TableHead className="text-xs">Project</TableHead>
                <TableHead className="text-xs">Customer</TableHead>
                <TableHead className="text-xs">Date</TableHead>
                <TableHead className="text-xs text-right">Taxable</TableHead>
                <TableHead className="text-xs text-right">GST</TableHead>
                <TableHead className="text-xs text-right">Grand Total</TableHead>
                <TableHead className="text-xs text-right">Remaining After</TableHead>
                <TableHead className="text-xs">Status</TableHead>
                <TableHead className="text-xs text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loadingDrafts ? (
                <TableRow>
                  <TableCell colSpan={10} className="text-center py-8">
                    <Loader2 className="h-5 w-5 animate-spin inline text-indigo-600" />
                  </TableCell>
                </TableRow>
              ) : displayedDrafts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={10} className="text-center py-8 text-xs text-muted-foreground">
                    No BOQ progress invoice drafts saved yet. Select a project above and click <strong>Save Draft in BOQ</strong>.
                  </TableCell>
                </TableRow>
              ) : (
                displayedDrafts.map((d) => (
                  <TableRow key={d.id} className="text-xs">
                    <TableCell className="font-semibold">
                      <div>{d.title}</div>
                      <div className="text-[10px] text-muted-foreground">{d.lineCount} item(s) • {d.versionLabel || "BOQ"}</div>
                    </TableCell>
                    <TableCell className="max-w-[180px] truncate" title={d.projectName}>{d.projectName || "—"}</TableCell>
                    <TableCell>{d.customerName}</TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">{d.invoiceDate}</TableCell>
                    <TableCell className="text-right tabular-nums">{inr(d.subTotal)}</TableCell>
                    <TableCell className="text-right tabular-nums">{inr(d.gstAmount)}</TableCell>
                    <TableCell className="text-right tabular-nums font-bold">{inr(d.totalEstimate)}</TableCell>
                    <TableCell className="text-right tabular-nums text-emerald-700">{inr(d.remainingTotalAfter)}</TableCell>
                    <TableCell>
                      {d.status === "pushed" ? (
                        <Badge variant="outline" className="text-[10px] bg-emerald-50 text-emerald-700 border-emerald-200">
                          Sent · {d.zohoInvoiceNumber || "Zoho"}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px] bg-slate-100 text-slate-700">
                          Local Draft
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => openPreviewDraft(d.id)} title="Preview Invoice">
                          <Eye className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          disabled={downloadingPdfId === d.id}
                          onClick={() => handleDownloadDraftPdf(d.id, `${d.title}_${d.projectName}`)}
                          title="Download Draft PDF"
                        >
                          {downloadingPdfId === d.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                        </Button>
                        <Can module="invoices" action="create">
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => handleDuplicateDraft(d.id)} title="Duplicate Draft">
                            <Copy className="h-3.5 w-3.5" />
                          </Button>
                        </Can>
                        {d.status === "draft" && (
                          <>
                            <Can module="invoices" action="edit">
                              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => openEditSavedDraft(d.id)} title="Edit Draft">
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                            </Can>
                            <Can module="invoices" action="create">
                              <Button size="sm" className="h-7 text-xs gap-1" onClick={() => openSendToZohoModal(d)}>
                                <CloudUpload className="h-3 w-3" />
                                Send to Zoho Books
                              </Button>
                            </Can>
                            <Can module="invoices" action="delete">
                              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-rose-600" onClick={() => handleDeleteDraft(d)} title="Delete Draft">
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </Can>
                          </>
                        )}
                        {d.status === "pushed" && d.zohoInvoiceId && onOpenZohoInvoice && (
                          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onOpenZohoInvoice(d.zohoInvoiceId)}>
                            View in Zoho
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

      {/* Preview Customer Invoice Draft Dialog (Zoho-Style Tax Invoice Sheet) */}
      <Dialog open={previewLoading || !!previewDraft} onOpenChange={(o) => !o && setPreviewDraft(null)}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          {previewLoading || !previewDraft ? (
            <div className="py-12 text-center"><Loader2 className="h-6 w-6 animate-spin inline text-indigo-600" /></div>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center justify-between pr-6 text-base">
                  <span>Invoice Template Preview — {previewDraft.title}</span>
                  <Badge variant="outline" className="text-xs">
                    {previewDraft.status === "pushed" ? `Synced to Zoho (${previewDraft.zohoInvoiceNumber})` : "Local BOQ Draft"}
                  </Badge>
                </DialogTitle>
                <DialogDescription className="text-xs">
                  Preview matching the Tax Invoice Draft PDF layout. Once you click Send to Zoho Books, Zoho Books applies your active Zoho Invoice Template.
                </DialogDescription>
              </DialogHeader>

              {/* Printable White Invoice Sheet */}
              <div className="bg-white text-slate-900 border border-slate-300 rounded-md p-5 space-y-4 text-xs shadow-sm">
                {/* Company Logo + Tax Invoice Header */}
                <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pb-3 border-b-2 border-slate-800">
                  <div className="flex items-start gap-3">
                    <img
                      src="/logo.png"
                      alt="Company Logo"
                      className="h-14 w-auto object-contain shrink-0"
                      onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
                    />
                    <div className="space-y-0.5">
                      <div className="text-sm font-bold text-slate-900">
                        {previewDraft.companyProfile?.name || "Concept Trunk Interiors"}
                      </div>
                      <div className="text-[11px] text-slate-600">
                        {[previewDraft.companyProfile?.addressLine1, previewDraft.companyProfile?.addressLine2]
                          .filter(Boolean)
                          .join(", ") || "12/36, Indira Gandhi Street, Medavakkam"}
                      </div>
                      <div className="text-[11px] text-slate-600">
                        {previewDraft.companyProfile?.cityStateZip || "Chennai, Tamil Nadu - 600100"}, {previewDraft.companyProfile?.country || "India"}
                      </div>
                      <div className="text-[11px] text-slate-700 font-medium">
                        GSTIN: {previewDraft.companyProfile?.gstin || "33ASOPS5560M1Z1"} • Ph: {previewDraft.companyProfile?.phone || "9176145155"} • {previewDraft.companyProfile?.email || "sp@ctint.in"}
                      </div>
                    </div>
                  </div>
                  <div className="sm:text-right shrink-0">
                    <div className="text-xl font-bold tracking-tight text-slate-900">TAX INVOICE</div>
                    <div className="text-[11px] font-semibold text-indigo-700 mt-0.5">
                      {previewDraft.status === "pushed"
                        ? `ZOHO INV # ${previewDraft.zohoInvoiceNumber || previewDraft.zohoInvoiceId}`
                        : "BOQ PROFORMA / LOCAL DRAFT"}
                    </div>
                    <div className="text-[11px] text-slate-600 mt-0.5">Ref: {previewDraft.title}</div>
                  </div>
                </div>

                {/* 2-Column Bill To & Invoice Details Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 border border-slate-300 rounded-sm overflow-hidden">
                  <div className="p-3 sm:border-r border-b sm:border-b-0 border-slate-300 space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bill To</div>
                    <div className="font-bold text-sm text-slate-900">{previewDraft.customerName}</div>
                    <div className="text-[11px] text-slate-700">Project: {previewDraft.projectName || "—"}</div>
                    <div className="text-[11px] text-slate-600">
                      BOQ Ref: {previewDraft.versionLabel || "—"} • Place of Supply: {previewDraft.form?.placeOfSupply || `${previewDraft.companyProfile?.stateName || "Tamil Nadu"} (${previewDraft.companyProfile?.stateCode || "TN"})`}
                    </div>
                  </div>
                  <div className="p-3 space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Invoice Details</div>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-600">Draft / Ref No:</span>
                      <span className="font-semibold">{previewDraft.title}</span>
                    </div>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-600">Invoice Date:</span>
                      <span className="font-medium">{previewDraft.invoiceDate}</span>
                    </div>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-600">Payment Terms:</span>
                      <span className="font-medium">
                        {previewDraft.form?.paymentTerms === "0"
                          ? "Due on Receipt"
                          : previewDraft.form?.paymentTerms
                          ? `Net ${previewDraft.form.paymentTerms} Days`
                          : previewDraft.dueDate || "Net 30 Days"}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Line Items Table */}
                <div className="border border-slate-300 rounded-sm overflow-x-auto">
                  <Table>
                    <TableHeader className="bg-slate-100">
                      <TableRow>
                        <TableHead className="text-[11px] text-slate-800">#</TableHead>
                        <TableHead className="text-[11px] text-slate-800">Item &amp; Description</TableHead>
                        <TableHead className="text-[11px] text-slate-800">HSN/SAC</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">BOQ Qty</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">Prev %</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">Curr %</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">Curr Qty</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">Rate</TableHead>
                        <TableHead className="text-[11px] text-slate-800 text-right">Amount</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(previewDraft.form?.lineItems || []).map((l: any, idx: number) => (
                        <TableRow key={idx}>
                          <TableCell className="text-[11px]">{idx + 1}</TableCell>
                          <TableCell className="text-[11px]">
                            <div className="font-medium">{l.name}</div>
                            {l.description && l.description !== l.name && (
                              <div className="text-[10px] text-slate-500">{l.description}</div>
                            )}
                          </TableCell>
                          <TableCell className="text-[11px]">{l.hsn || "—"}</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums">{l.boqQty} {l.unit}</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums">{l.prevBilledPct}%</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums font-medium">{l.billPct}%</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums">{l.quantity} {l.unit}</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums">{inr(l.rate)}</TableCell>
                          <TableCell className="text-[11px] text-right tabular-nums font-semibold">{inr(l.lineAmount)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                {/* Bottom Grid: RA Tracker + Tax Breakdown & Signatory */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
                  <div className="bg-slate-50 border border-slate-300 rounded-sm p-3 space-y-1 text-[11px]">
                    <div className="font-bold uppercase tracking-wider text-[10px] text-slate-600 mb-1">
                      BOQ Contract Billing Summary (RA Tracker)
                    </div>
                    <div className="flex justify-between">
                      <span>Finalized BOQ Contract Value:</span>
                      <strong>{inr(previewDraft.contractTotal)}</strong>
                    </div>
                    <div className="flex justify-between">
                      <span>Previously Billed Value:</span>
                      <strong>{inr(previewDraft.prevBilledTotal)}</strong>
                    </div>
                    <div className="flex justify-between text-emerald-700">
                      <span>Remaining Balance After This Bill:</span>
                      <strong>{inr(previewDraft.remainingTotalAfter)}</strong>
                    </div>
                  </div>

                  <div className="space-y-3">
                    <div className="border border-slate-300 rounded-sm divide-y divide-slate-200 text-[11px]">
                      <div className="flex justify-between px-3 py-1.5">
                        <span>Sub Total (Taxable)</span>
                        <span className="tabular-nums font-medium">{inr(previewDraft.subTotal)}</span>
                      </div>
                      {Number(previewDraft.gstPct || 0) > 0 && (
                        <>
                          <div className="flex justify-between px-3 py-1.5">
                            <span>CGST ({Number(previewDraft.gstPct) / 2}%)</span>
                            <span className="tabular-nums">{inr(round2(Number(previewDraft.gstAmount || 0) / 2))}</span>
                          </div>
                          <div className="flex justify-between px-3 py-1.5">
                            <span>SGST ({Number(previewDraft.gstPct) / 2}%)</span>
                            <span className="tabular-nums">{inr(round2(Number(previewDraft.gstAmount || 0) - round2(Number(previewDraft.gstAmount || 0) / 2)))}</span>
                          </div>
                        </>
                      )}
                      <div className="flex justify-between px-3 py-2 bg-slate-100 font-bold text-xs text-slate-900">
                        <span>Invoice Grand Total</span>
                        <span className="tabular-nums">{inr(previewDraft.totalEstimate)}</span>
                      </div>
                    </div>

                    <div className="border border-slate-300 rounded-sm p-3 text-center text-[11px]">
                      <div className="text-slate-600">For {previewDraft.companyProfile?.name || "Concept Trunk Interiors"}</div>
                      <div className="h-8" />
                      <div className="font-bold text-slate-800">Authorised Signatory</div>
                    </div>
                  </div>
                </div>

                {(previewDraft.form?.notes || previewDraft.form?.terms) && (
                  <div className="border-t pt-2 text-[11px] text-slate-600 space-y-1">
                    {previewDraft.form?.notes && <div><strong>Notes:</strong> {previewDraft.form.notes}</div>}
                    {previewDraft.form?.terms && <div><strong>Terms &amp; Conditions:</strong> {previewDraft.form.terms}</div>}
                  </div>
                )}
              </div>

              <DialogFooter className="gap-2">
                <Button variant="outline" size="sm" onClick={() => handleDownloadDraftPdf(previewDraft.id, `${previewDraft.title}_${previewDraft.projectName}`)}>
                  <Printer className="h-3.5 w-3.5 mr-1.5" />
                  Download Tax Invoice Draft PDF
                </Button>
                {previewDraft.status === "draft" && (
                  <Button
                    size="sm"
                    onClick={() => {
                      const d = previewDraft;
                      setPreviewDraft(null);
                      openSendToZohoModal(d);
                    }}
                  >
                    <CloudUpload className="h-3.5 w-3.5 mr-1.5" />
                    Send to Zoho Books
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Explicit Manual Send to Zoho Books Dialog */}
      <Dialog open={!!pushTarget} onOpenChange={(o) => !o && !pushing && setPushTarget(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CloudUpload className="h-4 w-4 text-indigo-600" />
              Send Customer Invoice to Zoho Books?
            </DialogTitle>
            <DialogDescription className="text-xs">
              This will create <strong>{pushTarget?.title}</strong> ({inr(pushTarget?.totalEstimate || 0)}) as a Customer Invoice in Zoho Books. Nothing is ever pushed automatically.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-xs py-1">
            <div className="space-y-1">
              <Label className="text-xs font-semibold">Zoho Books Customer *</Label>
              <Input
                value={zCustQuery}
                onChange={(e) => searchZohoCustomers(e.target.value)}
                placeholder="Type to search customer in Zoho Books..."
                className="h-8 text-xs"
              />
              {zCustResults.length > 0 && (
                <div className="max-h-36 overflow-y-auto border rounded-md divide-y">
                  {zCustResults.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setPushCustId(c.id);
                        setPushCustName(c.name);
                        setZCustQuery(c.name);
                      }}
                      className={`w-full px-2.5 py-1.5 text-left flex justify-between items-center cursor-pointer ${
                        pushCustId === c.id ? "bg-indigo-50 text-indigo-700 font-semibold" : "hover:bg-muted"
                      }`}
                    >
                      <span>{c.name}</span>
                      <span className="text-[10px] text-muted-foreground">{c.gstin || c.email || ""}</span>
                    </button>
                  ))}
                </div>
              )}
              {pushCustId ? (
                <div className="text-[11px] text-emerald-700 flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Selected Zoho Customer: <strong>{pushCustName}</strong>
                </div>
              ) : (
                <div className="text-[11px] text-amber-700">
                  Select a Zoho Customer from the search results above before sending.
                </div>
              )}
            </div>

            {zTaxes.length > 0 && (
              <div className="space-y-1">
                <Label className="text-xs font-semibold">Zoho GST Tax Mapping (Optional)</Label>
                <Select value={pushTaxId || "__none__"} onValueChange={(v) => setPushTaxId(v === "__none__" ? "" : v)}>
                  <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">No Zoho Tax ID (or Zoho default)</SelectItem>
                    {zTaxes.map((t) => (
                      <SelectItem key={t.id} value={t.id} className="text-xs">
                        {t.name} ({t.percentage}%)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <label className="flex items-center gap-2 text-xs pt-1 cursor-pointer">
              <input
                type="checkbox"
                checked={pushMarkSent}
                onChange={(e) => setPushMarkSent(e.target.checked)}
              />
              Mark invoice as Sent in Zoho Books (leave unchecked to create as Draft in Zoho)
            </label>
          </div>

          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setPushTarget(null)} disabled={pushing}>
              Cancel
            </Button>
            <Button size="sm" onClick={confirmSendToZoho} disabled={pushing || !pushCustId}>
              {pushing && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
              Confirm Send to Zoho Books
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
