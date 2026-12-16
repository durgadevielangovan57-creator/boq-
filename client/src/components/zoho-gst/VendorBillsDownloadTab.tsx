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
  Search,
} from "lucide-react";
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

export function VendorBillsDownloadTab({ mappingData, onGoToMapping }: VendorBillsDownloadTabProps) {
  const { toast } = useToast();
  const [selectedBoqId, setSelectedBoqId] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState("");
  const [searchBills, setSearchBills] = useState("");
  const [loadingBills, setLoadingBills] = useState(false);
  const [billsResult, setBillsResult] = useState<any | null>(null);
  const [packagingZip, setPackagingZip] = useState(false);
  const [downloadSummary, setDownloadSummary] = useState<any | null>(null);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);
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

  const loadBillsForProject = async (boqId: string) => {
    setSelectedBoqId(boqId);
    setBillsResult(null);
    setDownloadSummary(null);
    setPage(1);
    setLoadingBills(true);
    try {
      const res = await apiFetch(`/api/zoho-vendor-bills-gst/projects/${encodeURIComponent(boqId)}/bills`);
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
    if (!selectedBoqId) return;
    setPackagingZip(true);
    try {
      const res = await apiFetch(
        `/api/zoho-vendor-bills-gst/projects/${encodeURIComponent(selectedBoqId)}/download-zip`,
        {
          method: "POST",
          body: JSON.stringify(onlyBillIds ? { onlyBillIds } : {}),
        }
      );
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
          description: `${d.summary.downloadedFilesCount} attachment file(s) packaged.`,
        });
      } else {
        toast({
          title: "No attachments available",
          description: "None of the selected bills have uploaded vendor attachments.",
          variant: "destructive",
        });
      }
    } catch (e: any) {
      toast({ title: "Download failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setPackagingZip(false);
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

  const filteredBills = useMemo(() => {
    const list: any[] = billsResult?.bills || [];
    const q = searchBills.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (b) =>
        b.billNumber.toLowerCase().includes(q) ||
        b.vendorName.toLowerCase().includes(q) ||
        b.referenceNumber.toLowerCase().includes(q)
    );
  }, [billsResult, searchBills]);

  const totalPages = Math.max(1, Math.ceil(filteredBills.length / pageSize));
  const pagedBills = filteredBills.slice((page - 1) * pageSize, page * pageSize);

  return (
    <div className="space-y-5">
      {/* Project Selection Bar */}
      <Card className="border border-border shadow-none">
        <CardHeader className="p-4 pb-3 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <FolderOpen className="h-4 w-4 text-primary" />
              Project-Wise Vendor Bills Download
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Select a mapped BOQ project to retrieve all Zoho Books vendor bills and download original attachments as a ZIP (`VendorName_BillNumber_BillDate`).
            </p>
          </div>
          {mappedList.length === 0 && (
            <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={onGoToMapping}>
              Go to Project Mapping
            </Button>
          )}
        </CardHeader>
        <CardContent className="p-4">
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

            {selectedBoqId && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-9 text-xs gap-1.5 cursor-pointer"
                  disabled={loadingBills}
                  onClick={() => loadBillsForProject(selectedBoqId)}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingBills ? "animate-spin" : ""}`} />
                  Reload Bills
                </Button>
                <Button
                  size="sm"
                  className="h-9 text-xs font-semibold gap-1.5 cursor-pointer"
                  disabled={loadingBills || packagingZip || !(billsResult?.summary?.billsWithAttachments > 0)}
                  onClick={() => handleDownloadZip()}
                >
                  {packagingZip ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Archive className="h-3.5 w-3.5" />
                  )}
                  {packagingZip
                    ? "Fetching & Packaging ZIP..."
                    : `Download All Attachments ZIP (${billsResult?.summary?.billsWithAttachments ?? 0})`}
                </Button>
              </div>
            )}
          </div>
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
              <div className="text-xs font-bold uppercase tracking-wider text-foreground">
                Zoho Project Bills ({filteredBills.length})
              </div>
              <div className="relative w-64">
                <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                <Input
                  placeholder="Search bill #, vendor..."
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
                    <TableHead className="text-xs text-right">Total</TableHead>
                    <TableHead className="text-xs text-center">Status</TableHead>
                    <TableHead className="text-xs">Attachment</TableHead>
                    <TableHead className="text-xs text-right">Zoho Bill PDF</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pagedBills.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center py-10 text-xs text-muted-foreground">
                        No bills found in Zoho Books for this mapped project.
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
                        <TableCell className="text-right font-medium tabular-nums">{formatCurrency(b.total)}</TableCell>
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
    </div>
  );
}
