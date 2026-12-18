import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  Download,
  FileText,
  FolderOpen,
  Loader2,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  CheckCircle2,
  XCircle,
  Calendar,
  FileSpreadsheet,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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
import { formatCurrency, formatDate } from "@/lib/reportsExport";
import type { MappingOverviewData } from "./ProjectMappingTab";

interface VendorBillsDownloadTabProps {
  mappingData: MappingOverviewData | null;
  onGoToMapping: () => void;
}

function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const FY_MONTHS = [
  { num: 4, name: "April" },
  { num: 5, name: "May" },
  { num: 6, name: "June" },
  { num: 7, name: "July" },
  { num: 8, name: "August" },
  { num: 9, name: "September" },
  { num: 10, name: "October" },
  { num: 11, name: "November" },
  { num: 12, name: "December" },
  { num: 1, name: "January" },
  { num: 2, name: "February" },
  { num: 3, name: "March" },
];

function computeMonthBounds(fy: string, monthNum: number) {
  const startYr = Number(fy.slice(0, 4));
  const calYr = monthNum >= 4 ? startYr : startYr + 1;
  const lastDay = new Date(Date.UTC(calYr, monthNum, 0)).getUTCDate();
  const mPad = String(monthNum).padStart(2, "0");
  return {
    fromDate: `${calYr}-${mPad}-01`,
    toDate: `${calYr}-${mPad}-${String(lastDay).padStart(2, "0")}`,
    calYr,
  };
}

function getFinancialYearOptions() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const curStart = m >= 4 ? y : y - 1;
  return [0, 1, 2, 3].map((off) => {
    const sy = curStart - off;
    return { id: `${sy}-${sy + 1}`, label: `FY ${sy}–${sy + 1}` };
  });
}

export function VendorBillsDownloadTab({ mappingData, onGoToMapping }: VendorBillsDownloadTabProps) {
  const { toast } = useToast();
  const fyOptions = useMemo(() => getFinancialYearOptions(), []);
  const now = new Date();
  const initialMonth = now.getMonth() + 1;
  const initialBounds = computeMonthBounds(fyOptions[0].id, initialMonth);

  const [scopeMode, setScopeMode] = useState<"project" | "all">("project");
  const [financialYear, setFinancialYear] = useState(fyOptions[0].id);
  const [month, setMonth] = useState<number>(initialMonth);
  const [fromDate, setFromDate] = useState(initialBounds.fromDate);
  const [toDate, setToDate] = useState(initialBounds.toDate);
  const [filterByDates, setFilterByDates] = useState(true);
  const [filterProjectByDates, setFilterProjectByDates] = useState(false);

  const [selectedBoqId, setSelectedBoqId] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState("");
  const [searchBills, setSearchBills] = useState("");
  const [loadingBills, setLoadingBills] = useState(false);
  const [billsResult, setBillsResult] = useState<any | null>(null);
  const [packagingZip, setPackagingZip] = useState(false);
  const [downloadSummary, setDownloadSummary] = useState<any | null>(null);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);
  const [poFilter, setPoFilter] = useState<"all" | "over_billed" | "no_po_linked">("all");
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectBill, setInspectBill] = useState<any | null>(null);
  const [inspectPoId, setInspectPoId] = useState<string>("");
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectResult, setInspectResult] = useState<any | null>(null);
  const [poPickerOpen, setPoPickerOpen] = useState(false);
  const [poPickerSearch, setPoPickerSearch] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const mappedList = mappingData?.mappings || [];
  const filteredMapped = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return q
      ? mappedList.filter(
          (m) =>
            m.boqProjectName.toLowerCase().includes(q) ||
            m.zohoProjectName.toLowerCase().includes(q)
        )
      : mappedList;
  }, [mappedList, pickerSearch]);

  const activeMapping = mappedList.find((m) => m.boqProjectId === selectedBoqId);

  const handlePeriodChange = (nextFy: string, nextMonth: number) => {
    setFinancialYear(nextFy);
    setMonth(nextMonth);
    const bounds = computeMonthBounds(nextFy, nextMonth);
    setFromDate(bounds.fromDate);
    setToDate(bounds.toDate);
  };

  const buildScopeQuery = (refresh = false) => {
    const p = new URLSearchParams();
    p.set("scope", scopeMode);
    if (scopeMode === "project" && selectedBoqId) {
      p.set("boqProjectId", selectedBoqId);
    }
    const useDateFilter = scopeMode === "all" ? filterByDates : filterProjectByDates;
    if (useDateFilter) {
      p.set("financialYear", financialYear);
      p.set("month", String(month));
      if (fromDate) p.set("fromDate", fromDate);
      if (toDate) p.set("toDate", toDate);
    } else if (scopeMode === "all") {
      p.set("allDates", "1");
    }
    if (refresh) p.set("refresh", "1");
    return p.toString();
  };

  const loadBills = async (opts?: { boqId?: string; scopeOverride?: "project" | "all"; refresh?: boolean; useDates?: boolean }) => {
    const activeScope = opts?.scopeOverride ?? scopeMode;
    const activeBoq = opts?.boqId !== undefined ? opts.boqId : selectedBoqId;
    const useDates =
      opts?.useDates !== undefined
        ? opts.useDates
        : activeScope === "all"
        ? filterByDates
        : filterProjectByDates;
    if (opts?.boqId !== undefined) setSelectedBoqId(opts.boqId);
    if (activeScope === "project" && !activeBoq) return;

    setBillsResult(null);
    setDownloadSummary(null);
    setPage(1);
    setLoadingBills(true);
    try {
      const p = new URLSearchParams();
      p.set("scope", activeScope);
      if (activeScope === "project") p.set("boqProjectId", activeBoq);
      if (useDates) {
        p.set("financialYear", financialYear);
        p.set("month", String(month));
        if (fromDate) p.set("fromDate", fromDate);
        if (toDate) p.set("toDate", toDate);
      } else if (activeScope === "all") {
        p.set("allDates", "1");
      }
      if (opts?.refresh) p.set("refresh", "1");

      const res = await apiFetch(`/api/zoho-vendor-bills-gst/bills/by-period?${p.toString()}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ title: "Failed to load bills", description: d?.error || `Error ${res.status}`, variant: "destructive" });
        return;
      }
      setBillsResult(d);
    } finally {
      setLoadingBills(false);
    }
  };

  const loadBillsForProject = async (boqId: string) => {
    await loadBills({ boqId, scopeOverride: "project" });
  };

  const triggerBlobDownload = async (url: string, fallbackName: string) => {
    const res = await apiFetch(url);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d?.error || `Download failed (${res.status})`);
    }
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(blobUrl);
  };

  const handleDownloadZip = async (onlyBillIds?: string[]) => {
    if (scopeMode === "project" && !selectedBoqId) return;
    setPackagingZip(true);
    try {
      const useDateFilter = scopeMode === "all" ? filterByDates : filterProjectByDates;
      const bodyPayload: any = {
        scope: scopeMode,
        includeReportInZip: true,
        ...(scopeMode === "project" ? { boqProjectId: selectedBoqId } : {}),
        ...(useDateFilter
          ? { financialYear, month, fromDate, toDate }
          : scopeMode === "all"
          ? { allDates: true }
          : {}),
        ...(onlyBillIds ? { onlyBillIds } : {}),
      };
      const res = await apiFetch(`/api/zoho-vendor-bills-gst/bills/by-period/download-zip`, {
        method: "POST",
        body: JSON.stringify(bodyPayload),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ title: "ZIP preparation failed", description: d?.error || `Error ${res.status}`, variant: "destructive" });
        return;
      }
      setDownloadSummary(d);
      if (d.downloadToken) {
        await triggerBlobDownload(
          `/api/zoho-vendor-bills-gst/downloads/${encodeURIComponent(d.downloadToken)}`,
          d.zipFilename || "Vendor_Bills.zip"
        );
        toast({
          title: "ZIP Downloaded",
          description: `${d.summary.downloadedFilesCount} attachment file(s) + register report packaged.`,
        });
      } else {
        toast({
          title: "No files to package",
          description: "No vendor bills or attachments were found for this selection.",
          variant: "destructive",
        });
      }
    } catch (e: any) {
      toast({ title: "Download failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setPackagingZip(false);
    }
  };

  const handleExportRegister = async (format: "xlsx" | "pdf") => {
    try {
      const qs = buildScopeQuery(false);
      await triggerBlobDownload(
        `/api/zoho-vendor-bills-gst/bills/by-period/export?${qs}&format=${format}`,
        `Vendor_Bills_Register_${fromDate || "all"}.${format}`
      );
      toast({ title: "Bills Report Exported", description: `Downloaded ${format.toUpperCase()} report.` });
    } catch (e: any) {
      toast({ title: "Export failed", description: e?.message || "Error", variant: "destructive" });
    }
  };

  const handleDownloadBillPdf = async (billId: string, billNumber: string) => {
    setDownloadingPdfId(billId);
    try {
      await triggerBlobDownload(
        `/api/zoho-vendor-bills-gst/bills/${encodeURIComponent(billId)}/pdf`,
        `Bill_${billNumber.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`
      );
    } catch (e: any) {
      toast({ title: "Could not download bill PDF", description: e?.message || "Failed", variant: "destructive" });
    } finally {
      setDownloadingPdfId(null);
    }
  };

  const runAttachmentPoCheck = async (billObj: any, overridePoId?: string) => {
    setInspectBill(billObj);
    setInspectOpen(true);
    setInspectLoading(true);
    setInspectResult(null);
    const targetPoId = overridePoId !== undefined ? overridePoId : (billObj.linkedPos?.[0]?.poId || "");
    setInspectPoId(targetPoId);
    try {
      const res = await apiFetch(
        `/api/zoho-vendor-bills-gst/bills/${encodeURIComponent(billObj.billId)}/check-attachment-po`,
        {
          method: "POST",
          body: JSON.stringify({
            boqProjectId: selectedBoqId || undefined,
            poId: targetPoId || undefined,
          }),
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d?.error || `Check failed (${res.status})`);
      setInspectResult(d);
    } catch (e: any) {
      toast({
        title: "Comparison check failed",
        description: e?.message || "Could not compare attachment with PO",
        variant: "destructive",
      });
    } finally {
      setInspectLoading(false);
    }
  };

  const filteredBills = useMemo(() => {
    const list: any[] = billsResult?.bills || [];
    const q = searchBills.trim().toLowerCase();
    return list.filter((b) => {
      if (poFilter === "over_billed" && b.poMatchStatus !== "over_billed") return false;
      if (poFilter === "no_po_linked" && b.poMatchStatus !== "no_po_linked") return false;
      if (!q) return true;
      return (
        b.billNumber.toLowerCase().includes(q) ||
        b.vendorName.toLowerCase().includes(q) ||
        b.referenceNumber.toLowerCase().includes(q) ||
        (b.linkedPos || []).some((p: any) => p.poNumber.toLowerCase().includes(q))
      );
    });
  }, [billsResult, searchBills, poFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredBills.length / pageSize));
  const pagedBills = filteredBills.slice((page - 1) * pageSize, page * pageSize);

  return (
    <div className="space-y-5">
      {/* Project / Period Selection Bar */}
      <Card className="border border-border shadow-none">
        <CardHeader className="p-4 pb-3 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <FolderOpen className="h-4 w-4 text-primary" />
              Vendor Bills &amp; Attachments Download
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Download original vendor attachments (`VendorName_BillNumber_BillDate`) and the Bills Register Report either by mapped project or across the entire Zoho organization for a month / custom period.
            </p>
          </div>
          <div className="inline-flex rounded-md border border-border overflow-hidden text-xs shrink-0">
            <button
              type="button"
              onClick={() => {
                setScopeMode("project");
                setBillsResult(null);
                setDownloadSummary(null);
              }}
              className={`px-3 py-1.5 cursor-pointer flex items-center gap-1.5 ${
                scopeMode === "project" ? "bg-primary text-primary-foreground font-semibold" : "bg-background hover:bg-muted"
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Mapped Project
            </button>
            <button
              type="button"
              onClick={() => {
                setScopeMode("all");
                loadBills({ scopeOverride: "all", useDates: filterByDates });
              }}
              className={`px-3 py-1.5 border-l border-border cursor-pointer flex items-center gap-1.5 ${
                scopeMode === "all" ? "bg-primary text-primary-foreground font-semibold" : "bg-background hover:bg-muted"
              }`}
            >
              <Calendar className="h-3.5 w-3.5" />
              All Projects (Month / All Bills)
            </button>
          </div>
        </CardHeader>
        <CardContent className="p-4 space-y-3">
          {scopeMode === "all" && (
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
              <label className="inline-flex items-center gap-2 text-xs h-8 px-2.5 border rounded-md cursor-pointer select-none bg-background">
                <input
                  type="checkbox"
                  checked={filterByDates}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFilterByDates(next);
                    loadBills({ scopeOverride: "all", useDates: next });
                  }}
                />
                Filter by Month / Date Range
              </label>
              {!filterByDates && (
                <span className="text-[11px] text-muted-foreground">
                  Showing all vendor bills across every Zoho Books project &amp; all dates.
                </span>
              )}
            </div>
          )}
          {scopeMode === "project" && (
            <div className="flex flex-col md:flex-row items-stretch md:items-end gap-3">
              <div className="flex-1 max-w-lg space-y-1">
                <label className="text-xs font-semibold text-foreground">Mapped BOQ Project</label>
                <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
                  <PopoverTrigger asChild>
                    <Button variant="outline" className="w-full justify-between h-9 text-xs font-normal cursor-pointer">
                      <span className="truncate">
                        {activeMapping
                          ? `${activeMapping.boqProjectName}  →  ${activeMapping.zohoProjectName}`
                          : mappedList.length > 0
                          ? `Select mapped project (${mappedList.length} available)...`
                          : "No mapped projects yet — map in Project Mapping tab"}
                      </span>
                      <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0 ml-2" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[420px] p-2" align="start">
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                        <Input
                          placeholder="Search mapped projects..."
                          value={pickerSearch}
                          onChange={(e) => setPickerSearch(e.target.value)}
                          className="h-8 pl-8 text-xs"
                          autoFocus
                        />
                      </div>
                      <div className="max-h-64 overflow-y-auto space-y-0.5 text-xs">
                        {filteredMapped.map((m) => (
                          <button
                            key={m.boqProjectId}
                            type="button"
                            onClick={() => {
                              setPickerOpen(false);
                              loadBillsForProject(m.boqProjectId);
                            }}
                            className={`w-full flex items-center justify-between px-2.5 py-2 rounded text-left cursor-pointer ${
                              selectedBoqId === m.boqProjectId ? "bg-primary/10 text-primary font-semibold" : "hover:bg-muted"
                            }`}
                          >
                            <div className="min-w-0 pr-2">
                              <div className="truncate font-medium">{m.boqProjectName}</div>
                              <div className="text-[10px] text-muted-foreground truncate">
                                Zoho: {m.zohoProjectName}
                              </div>
                            </div>
                            {selectedBoqId === m.boqProjectId && <Check className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        ))}
                        {filteredMapped.length === 0 && (
                          <div className="py-4 text-center text-muted-foreground">No mapped projects match.</div>
                        )}
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
              {mappedList.length === 0 && (
                <Button size="sm" variant="outline" className="h-9 text-xs cursor-pointer" onClick={onGoToMapping}>
                  Go to Project Mapping
                </Button>
              )}
              {selectedBoqId && (
                <label className="inline-flex items-center gap-2 text-xs h-9 px-2.5 border rounded-md cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={filterProjectByDates}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setFilterProjectByDates(next);
                      loadBills({ scopeOverride: "project", useDates: next });
                    }}
                  />
                  Filter by Month / Date Range
                </label>
              )}
            </div>
          )}

          {((scopeMode === "all" && filterByDates) || (scopeMode === "project" && selectedBoqId && filterProjectByDates)) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
              <div className="space-y-1">
                <label className="text-xs font-semibold">Financial Year</label>
                <Select
                  value={financialYear}
                  onValueChange={(v) => handlePeriodChange(v, month)}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {fyOptions.map((fy) => (
                      <SelectItem key={fy.id} value={fy.id} className="text-xs">{fy.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold">Month</label>
                <Select
                  value={String(month)}
                  onValueChange={(v) => handlePeriodChange(financialYear, Number(v))}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FY_MONTHS.map((m) => {
                      const b = computeMonthBounds(financialYear, m.num);
                      return (
                        <SelectItem key={m.num} value={String(m.num)} className="text-xs">
                          {m.name} {b.calYr}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold">From Date</label>
                <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="h-9 text-xs" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold">To Date</label>
                <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="h-9 text-xs" />
              </div>
            </div>
          )}

          {(scopeMode === "all" || selectedBoqId) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="outline"
                size="sm"
                className="h-9 text-xs gap-1.5 cursor-pointer"
                disabled={loadingBills}
                onClick={() => loadBills({ refresh: true })}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingBills ? "animate-spin" : ""}`} />
                {scopeMode === "all"
                  ? filterByDates
                    ? "Load Period Bills"
                    : "Load All Bills"
                  : "Reload Bills"}
              </Button>
              <Button
                size="sm"
                className="h-9 text-xs font-semibold gap-1.5 cursor-pointer"
                disabled={loadingBills || packagingZip || !billsResult || billsResult.bills?.length === 0}
                onClick={() => handleDownloadZip()}
              >
                {packagingZip ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
                {packagingZip
                  ? "Fetching & Packaging ZIP..."
                  : `Download Attachments + Report ZIP (${billsResult?.summary?.billsWithAttachments ?? 0} files)`}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-9 text-xs gap-1.5 cursor-pointer"
                disabled={loadingBills || !billsResult || billsResult.bills?.length === 0}
                onClick={() => handleExportRegister("xlsx")}
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-700" />
                Bills Report Excel
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-9 text-xs gap-1.5 cursor-pointer"
                disabled={loadingBills || !billsResult || billsResult.bills?.length === 0}
                onClick={() => handleExportRegister("pdf")}
              >
                <FileText className="h-3.5 w-3.5" />
                Bills Report PDF
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {loadingBills && (
        <div className="bg-card border border-border rounded-lg py-16 flex flex-col items-center gap-2">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
          <p className="text-xs text-muted-foreground">Retrieving vendor bills & attachment metadata from Zoho Books...</p>
        </div>
      )}

      {/* Download Summary Banner */}
      {downloadSummary && (
        <Card className="border border-emerald-200 bg-emerald-50/40 shadow-none">
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-foreground">Download Summary</h3>
              {downloadSummary.failedDownloads?.length > 0 && (
                <Button
                  size="sm"
                  variant="destructive"
                  className="h-7 text-xs gap-1 cursor-pointer"
                  disabled={packagingZip}
                  onClick={() =>
                    handleDownloadZip(downloadSummary.failedDownloads.map((f: any) => f.billId))
                  }
                >
                  <RotateCcw className="h-3 w-3" />
                  Retry Failed ({downloadSummary.failedDownloads.length})
                </Button>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">Bills Found</div>
                <div className="text-base font-bold mt-0.5">{downloadSummary.summary.totalBillsFound}</div>
              </div>
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">With Attachments</div>
                <div className="text-base font-bold mt-0.5">{downloadSummary.summary.billsWithAttachments}</div>
              </div>
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">Downloaded</div>
                <div className="text-base font-bold text-emerald-700 mt-0.5">
                  {downloadSummary.summary.successfullyDownloaded} ({downloadSummary.summary.downloadedFilesCount} files)
                </div>
              </div>
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">Without Attachments</div>
                <div className="text-base font-bold text-amber-700 mt-0.5">{downloadSummary.summary.billsWithoutAttachments}</div>
              </div>
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">Failed</div>
                <div className="text-base font-bold text-rose-700 mt-0.5">{downloadSummary.summary.failedDownloadsCount}</div>
              </div>
              <div className="bg-card border rounded p-2.5">
                <div className="text-[10px] text-muted-foreground uppercase font-semibold">Total Size</div>
                <div className="text-base font-bold mt-0.5">{formatBytes(downloadSummary.summary.totalDownloadedBytes)}</div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Bills Table & Missing Attachments */}
      {billsResult && !loadingBills && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <Card className="border border-border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Total Bills Found</div>
                <div className="text-xl font-bold mt-1">{billsResult.summary.totalBillsFound}</div>
              </CardContent>
            </Card>
            <Card className="border border-border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">With Attachments</div>
                <div className="text-xl font-bold text-emerald-700 mt-1">{billsResult.summary.billsWithAttachments}</div>
              </CardContent>
            </Card>
            <Card className="border border-border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Missing Attachments</div>
                <div className="text-xl font-bold text-amber-700 mt-1">{billsResult.summary.billsWithoutAttachments}</div>
              </CardContent>
            </Card>
            <Card className="border border-border shadow-none">
              <CardContent className="p-3.5">
                <div className="text-[11px] uppercase font-semibold text-muted-foreground">Valid Billed Value</div>
                <div className="text-xl font-bold mt-1">{formatCurrency(billsResult.summary.totalBilledAmount)}</div>
              </CardContent>
            </Card>
          </div>

          <Card className="border border-border shadow-none overflow-hidden">
            <div className="px-4 py-3 border-b border-border flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="text-xs font-bold uppercase tracking-wider text-foreground">
                  Zoho Project Bills ({filteredBills.length})
                </div>
                <div className="inline-flex rounded-md border border-border overflow-hidden text-[11px]">
                  <button
                    type="button"
                    onClick={() => { setPoFilter("all"); setPage(1); }}
                    className={`px-2 py-1 cursor-pointer ${poFilter === "all" ? "bg-primary text-primary-foreground font-semibold" : "bg-background hover:bg-muted"}`}
                  >
                    All ({billsResult.bills.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPoFilter("over_billed"); setPage(1); }}
                    className={`px-2 py-1 border-l border-border cursor-pointer ${poFilter === "over_billed" ? "bg-rose-600 text-white font-semibold" : "bg-background hover:bg-muted text-rose-700"}`}
                  >
                    Over-Billed vs PO ({billsResult.summary.overBilledCount || 0})
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPoFilter("no_po_linked"); setPage(1); }}
                    className={`px-2 py-1 border-l border-border cursor-pointer ${poFilter === "no_po_linked" ? "bg-amber-600 text-white font-semibold" : "bg-background hover:bg-muted text-amber-700"}`}
                  >
                    No PO Linked ({billsResult.summary.noPoLinkedCount || 0})
                  </button>
                </div>
              </div>
              <div className="relative w-64">
                <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                <Input
                  placeholder="Search bill #, PO #, vendor..."
                  value={searchBills}
                  onChange={(e) => {
                    setSearchBills(e.target.value);
                    setPage(1);
                  }}
                  className="h-8 pl-8 text-xs bg-background"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader className="bg-muted/30">
                  <TableRow>
                    <TableHead className="text-xs w-10 text-center">#</TableHead>
                    <TableHead className="text-xs">Bill #</TableHead>
                    <TableHead className="text-xs">Bill Date</TableHead>
                    <TableHead className="text-xs">Vendor</TableHead>
                    {scopeMode === "all" && <TableHead className="text-xs">Project</TableHead>}
                    <TableHead className="text-xs text-right">Bill Total</TableHead>
                    <TableHead className="text-xs">Linked BOQ PO &amp; Variance</TableHead>
                    <TableHead className="text-xs text-center">Status</TableHead>
                    <TableHead className="text-xs">Attachment</TableHead>
                    <TableHead className="text-xs text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pagedBills.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={scopeMode === "all" ? 10 : 9} className="text-center py-10 text-xs text-muted-foreground">
                        No bills found matching the current filters.
                      </TableCell>
                    </TableRow>
                  ) : (
                    pagedBills.map((b, idx) => (
                      <TableRow key={b.billId} className="text-xs">
                        <TableCell className="text-center text-muted-foreground">{(page - 1) * pageSize + idx + 1}</TableCell>
                        <TableCell className="font-semibold">{b.billNumber}</TableCell>
                        <TableCell className="text-muted-foreground whitespace-nowrap">{formatDate(b.billDate)}</TableCell>
                        <TableCell>
                          <div className="font-medium">{b.vendorName}</div>
                          {b.vendorGstin && <div className="text-[10px] text-muted-foreground">GSTIN: {b.vendorGstin}</div>}
                        </TableCell>
                        {scopeMode === "all" && (
                          <TableCell className="max-w-[180px] truncate text-muted-foreground" title={b.projectName}>
                            {b.projectName || "—"}
                          </TableCell>
                        )}
                        <TableCell className="text-right font-medium tabular-nums">{formatCurrency(b.total)}</TableCell>
                        <TableCell>
                          {b.linkedPos && b.linkedPos.length > 0 ? (
                            <div className="space-y-0.5">
                              <div className="font-medium text-foreground">
                                {b.linkedPos.map((p: any) => p.poNumber).join(", ")}{" "}
                                <span className="text-muted-foreground font-normal">
                                  ({formatCurrency(b.linkedPoTotal)})
                                </span>
                              </div>
                              {b.poMatchStatus === "over_billed" && (
                                <Badge variant="outline" className="text-[10px] bg-rose-50 text-rose-700 border-rose-200">
                                  Over-Billed ({b.poVariance > 0 ? `+${formatCurrency(b.poVariance)}` : "Cum. Over PO"})
                                </Badge>
                              )}
                              {b.poMatchStatus === "exact_match" && (
                                <Badge variant="outline" className="text-[10px] bg-emerald-50 text-emerald-700 border-emerald-200">
                                  Matches PO
                                </Badge>
                              )}
                              {b.poMatchStatus === "within_po" && (
                                <Badge variant="outline" className="text-[10px] bg-blue-50 text-blue-700 border-blue-200">
                                  Within PO ({formatCurrency(Math.abs(b.poVariance))} left)
                                </Badge>
                              )}
                            </div>
                          ) : (
                            <Badge variant="outline" className="text-[10px] bg-amber-50 text-amber-800 border-amber-200">
                              No PO Linked
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          <Badge variant="outline" className="text-[10px] capitalize">{b.status.replace(/_/g, " ")}</Badge>
                        </TableCell>
                        <TableCell>
                          {b.hasAttachment ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                              <Paperclip className="h-3.5 w-3.5" />
                              {b.attachmentCount} file{b.attachmentCount > 1 ? "s" : ""}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-700">
                              <AlertTriangle className="h-3.5 w-3.5" /> Missing
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs gap-1 cursor-pointer"
                              disabled={!b.hasAttachment}
                              onClick={() => runAttachmentPoCheck(b)}
                              title={
                                b.hasAttachment
                                  ? "Compare attached vendor bill and Zoho bill against BOQ PO"
                                  : "No vendor bill file attached in Zoho Books — cannot verify attachment vs PO"
                              }
                            >
                              <Scale className="h-3 w-3" />
                              {b.hasAttachment ? "Check vs PO" : "No File"}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs gap-1 cursor-pointer"
                              disabled={downloadingPdfId === b.billId}
                              onClick={() => handleDownloadBillPdf(b.billId, b.billNumber)}
                            >
                              {downloadingPdfId === b.billId ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              Bill PDF
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            {filteredBills.length > pageSize && (
              <div className="px-4 py-2.5 border-t border-border flex items-center justify-between text-xs text-muted-foreground">
                <span>Page {page} of {totalPages}</span>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="outline" className="h-7 text-xs" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
                  <Button size="sm" variant="outline" className="h-7 text-xs" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</Button>
                </div>
              </div>
            )}
          </Card>

          {/* Separate Missing Attachments Section */}
          {billsResult.missingAttachments.length > 0 && (
            <Card className="border border-amber-200 bg-amber-50/30 shadow-none overflow-hidden">
              <div className="px-4 py-3 border-b border-amber-200 flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-bold text-amber-900">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  Missing Attachments ({billsResult.missingAttachments.length} Bills Without Vendor Uploads)
                </div>
                <span className="text-[11px] text-amber-800">
                  Original attachments not uploaded in Zoho Books — Zoho Bill PDF available below.
                </span>
              </div>
              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Bill #</TableHead>
                      <TableHead className="text-xs">Vendor</TableHead>
                      <TableHead className="text-xs">Bill Date</TableHead>
                      <TableHead className="text-xs text-right">Amount</TableHead>
                      <TableHead className="text-xs text-right">Download Zoho Bill PDF</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {billsResult.missingAttachments.map((m: any) => (
                      <TableRow key={m.billId} className="text-xs">
                        <TableCell className="font-semibold">{m.billNumber}</TableCell>
                        <TableCell>{m.vendorName}</TableCell>
                        <TableCell>{formatDate(m.billDate)}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatCurrency(m.total)}</TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs gap-1 cursor-pointer bg-card"
                            disabled={downloadingPdfId === m.billId}
                            onClick={() => handleDownloadBillPdf(m.billId, m.billNumber)}
                          >
                            <FileText className="h-3 w-3" />
                            Download Bill PDF
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </Card>
          )}
        </>
      )}

      {/* Read-Only Attachment vs Zoho Bill vs BOQ PO Comparison Dialog */}
      <Dialog open={inspectOpen} onOpenChange={setInspectOpen}>
        <DialogContent className="max-w-4xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Scale className="h-4 w-4 text-primary" />
              3-Way Verification: Vendor Attachment vs Zoho Bill vs BOQ PO
            </DialogTitle>
            <DialogDescription className="text-xs">
              Bill {inspectBill?.billNumber} ({inspectBill?.vendorName}) — strictly read-only check; never alters POs or Zoho Books.
            </DialogDescription>
          </DialogHeader>

          {/* Optional Searchable & Scrollable PO picker to compare against any BOQ PO in this project */}
          {billsResult?.projectPos?.length > 0 && inspectBill && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 bg-muted/30 border border-border rounded-md p-2.5 text-xs">
              <span className="font-medium text-muted-foreground shrink-0">Compare against BOQ PO:</span>
              <Popover open={poPickerOpen} onOpenChange={setPoPickerOpen}>
                <PopoverTrigger asChild>
                  <Button
                    variant="outline"
                    role="combobox"
                    className="h-8 w-full sm:w-[400px] justify-between text-xs bg-background font-normal cursor-pointer"
                  >
                    <span className="truncate">
                      {(() => {
                        if (!inspectPoId) return "Auto-detected Linked PO";
                        const found = (billsResult.projectPos || []).find((p: any) => p.poId === inspectPoId);
                        return found
                          ? `${found.poNumber} — ${found.vendorName} (${formatCurrency(found.total)})`
                          : "Select a BOQ PO...";
                      })()}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 opacity-50 shrink-0 ml-2" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[400px] max-w-[90vw] p-2" align="start">
                  <div className="space-y-2">
                    <div className="relative">
                      <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                      <Input
                        placeholder="Search PO #, vendor, amount..."
                        value={poPickerSearch}
                        onChange={(e) => setPoPickerSearch(e.target.value)}
                        className="h-8 pl-8 text-xs"
                        autoFocus
                      />
                    </div>
                    <div className="max-h-60 overflow-y-auto space-y-0.5 text-xs pr-1">
                      <button
                        type="button"
                        onClick={() => {
                          setPoPickerOpen(false);
                          setPoPickerSearch("");
                          runAttachmentPoCheck(inspectBill, "");
                        }}
                        className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left cursor-pointer ${
                          !inspectPoId ? "bg-primary/10 text-primary font-semibold" : "hover:bg-muted"
                        }`}
                      >
                        <span>Auto-detected Linked PO</span>
                        {!inspectPoId && <Check className="h-3.5 w-3.5 shrink-0" />}
                      </button>
                      {(billsResult.projectPos || [])
                        .filter((p: any) => {
                          const q = poPickerSearch.trim().toLowerCase();
                          if (!q) return true;
                          return (
                            String(p.poNumber || "").toLowerCase().includes(q) ||
                            String(p.vendorName || "").toLowerCase().includes(q) ||
                            String(p.total || "").includes(q)
                          );
                        })
                        .map((p: any) => (
                          <button
                            key={p.poId}
                            type="button"
                            onClick={() => {
                              setPoPickerOpen(false);
                              setPoPickerSearch("");
                              runAttachmentPoCheck(inspectBill, p.poId);
                            }}
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left cursor-pointer ${
                              inspectPoId === p.poId
                                ? "bg-primary/10 text-primary font-semibold"
                                : "hover:bg-muted"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="truncate font-medium">
                                {p.poNumber} — {p.vendorName}
                              </div>
                              <div className="text-[10px] text-muted-foreground">
                                Total: {formatCurrency(p.total)} • Status: {p.status}
                              </div>
                            </div>
                            {inspectPoId === p.poId && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                          </button>
                        ))}
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          )}

          {inspectLoading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
              Downloading original attachment &amp; comparing against Zoho Bill and BOQ PO...
            </div>
          ) : inspectResult ? (
            <div className="space-y-4 text-xs">
              {/* Verification Checks */}
              <div className="space-y-1.5">
                {(inspectResult.checks || []).map((c: any, idx: number) => (
                  <div
                    key={idx}
                    className={`rounded-md border px-3 py-2 flex items-start gap-2 ${
                      c.status === "mismatch"
                        ? "bg-rose-50 border-rose-200 text-rose-900"
                        : c.status === "warning"
                        ? "bg-amber-50 border-amber-200 text-amber-900"
                        : c.status === "match"
                        ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                        : "bg-blue-50 border-blue-200 text-blue-900"
                    }`}
                  >
                    {c.status === "mismatch" ? (
                      <XCircle className="h-4 w-4 text-rose-600 shrink-0 mt-0.5" />
                    ) : c.status === "match" ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <span className="font-semibold">{c.field}: </span>
                      <span>{c.detail}</span>
                    </div>
                  </div>
                ))}
              </div>

              {/* 3-Column Header Comparison */}
              <div className="border border-border rounded-md overflow-hidden">
                <Table>
                  <TableHeader className="bg-muted/40">
                    <TableRow>
                      <TableHead className="text-xs">Field</TableHead>
                      <TableHead className="text-xs">Vendor Attachment (Scanned)</TableHead>
                      <TableHead className="text-xs">Zoho Books Bill</TableHead>
                      <TableHead className="text-xs">BOQ Purchase Order</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    <TableRow>
                      <TableCell className="font-medium">Document #</TableCell>
                      <TableCell>{inspectResult.attachment?.extracted?.invoiceNumber || "—"}</TableCell>
                      <TableCell>{inspectResult.zohoBill?.billNumber || "—"}</TableCell>
                      <TableCell>{inspectResult.po?.poNumber || "Not Linked"}</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Vendor</TableCell>
                      <TableCell>{inspectResult.attachment?.extracted?.vendorName || "—"}</TableCell>
                      <TableCell>{inspectResult.zohoBill?.vendorName || "—"}</TableCell>
                      <TableCell>{inspectResult.po?.vendorName || "—"}</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Subtotal</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.attachment?.extracted?.subtotal != null
                          ? formatCurrency(inspectResult.attachment.extracted.subtotal)
                          : "—"}
                      </TableCell>
                      <TableCell className="tabular-nums">{formatCurrency(inspectResult.zohoBill?.subTotal || 0)}</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.po ? formatCurrency(inspectResult.po.subtotal) : "—"}
                      </TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Tax / GST</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.attachment?.extracted?.taxTotal != null
                          ? formatCurrency(inspectResult.attachment.extracted.taxTotal)
                          : "—"}
                      </TableCell>
                      <TableCell className="tabular-nums">{formatCurrency(inspectResult.zohoBill?.taxTotal || 0)}</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.po ? formatCurrency(inspectResult.po.tax) : "—"}
                      </TableCell>
                    </TableRow>
                    <TableRow className="bg-muted/20 font-semibold">
                      <TableCell>Grand Total</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.attachment?.extracted?.grandTotal != null
                          ? formatCurrency(inspectResult.attachment.extracted.grandTotal)
                          : "—"}
                      </TableCell>
                      <TableCell className="tabular-nums">{formatCurrency(inspectResult.zohoBill?.total || 0)}</TableCell>
                      <TableCell className="tabular-nums">
                        {inspectResult.po ? formatCurrency(inspectResult.po.total) : "—"}
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </div>

              {/* Side-by-side Line Items (PO vs Attachment) */}
              {(inspectResult.po?.lineItems?.length > 0 ||
                inspectResult.attachment?.extracted?.lineItems?.length > 0) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="border border-border rounded-md overflow-hidden">
                    <div className="px-3 py-1.5 bg-muted/40 border-b text-[11px] font-semibold">
                      BOQ PO Line Items ({inspectResult.po?.lineItems?.length || 0})
                    </div>
                    <div className="max-h-44 overflow-y-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="text-[11px]">Item</TableHead>
                            <TableHead className="text-[11px] text-right">Qty</TableHead>
                            <TableHead className="text-[11px] text-right">Rate</TableHead>
                            <TableHead className="text-[11px] text-right">Amt</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(inspectResult.po?.lineItems || []).map((li: any, i: number) => (
                            <TableRow key={i} className="text-[11px]">
                              <TableCell className="truncate max-w-[160px]" title={li.name}>{li.name}</TableCell>
                              <TableCell className="text-right tabular-nums">{li.qty}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(li.rate)}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(li.amount)}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                  <div className="border border-border rounded-md overflow-hidden">
                    <div className="px-3 py-1.5 bg-muted/40 border-b text-[11px] font-semibold">
                      Attachment Line Items ({inspectResult.attachment?.extracted?.lineItems?.length || 0})
                    </div>
                    <div className="max-h-44 overflow-y-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="text-[11px]">Item</TableHead>
                            <TableHead className="text-[11px] text-right">Qty</TableHead>
                            <TableHead className="text-[11px] text-right">Rate</TableHead>
                            <TableHead className="text-[11px] text-right">Amt</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(inspectResult.attachment?.extracted?.lineItems || []).map((li: any, i: number) => (
                            <TableRow key={i} className="text-[11px]">
                              <TableCell className="truncate max-w-[160px]" title={li.name}>{li.name}</TableCell>
                              <TableCell className="text-right tabular-nums">{li.qty}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(li.rate)}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(li.amount)}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                </div>
              )}

              {inspectResult.attachment && (
                <div className="text-[11px] text-muted-foreground">
                  Scanned file: <span className="font-medium">{inspectResult.attachment.fileName}</span> ({formatBytes(inspectResult.attachment.sizeBytes)}, method: {inspectResult.attachment.extractionMethod})
                </div>
              )}

              <div className="text-[11px] text-muted-foreground border-t pt-2">
                {inspectResult.disclaimer}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
