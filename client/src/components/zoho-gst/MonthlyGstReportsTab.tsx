import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileDown,
  FileSpreadsheet,
  FileText,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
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
import { formatCurrency, formatDate } from "@/lib/reportsExport";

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

function parseGstr2bJson(json: any): any[] {
  // Supports GST Portal GSTR-2B JSON (data.docdata.b2b or docdata.b2b or b2b)
  const b2b = json?.data?.docdata?.b2b || json?.docdata?.b2b || json?.b2b || [];
  if (!Array.isArray(b2b)) return [];
  const rows: any[] = [];
  for (const sup of b2b) {
    const gstin = String(sup?.ctin || sup?.gstin || "").trim();
    const vendorName = String(sup?.trdnm || sup?.supplierName || "-");
    const invs = Array.isArray(sup?.inv) ? sup.inv : [];
    for (const inv of invs) {
      const items = Array.isArray(inv?.items) ? inv.items : [];
      const sumTax = (k: string) =>
        items.length > 0
          ? items.reduce((s: number, it: any) => s + Number(it?.[k] || 0), 0)
          : Number(inv?.[k] || 0);
      const txval =
        items.length > 0
          ? items.reduce((s: number, it: any) => s + Number(it?.txval || 0), 0)
          : Number(inv?.txval || inv?.val || 0);
      // Normalize DD-MM-YYYY -> YYYY-MM-DD if needed
      let dt = String(inv?.dt || inv?.idt || "");
      const dmy = dt.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
      if (dmy) dt = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
      rows.push({
        gstin,
        vendorName,
        invoiceNumber: String(inv?.inum || ""),
        invoiceDate: dt,
        taxableAmount: txval,
        cgst: sumTax("cgst"),
        sgst: sumTax("sgst"),
        igst: sumTax("igst"),
        cess: sumTax("cess"),
      });
    }
  }
  return rows;
}

export function MonthlyGstReportsTab() {
  const { toast } = useToast();
  const fyOptions = useMemo(() => getFinancialYearOptions(), []);
  const now = new Date();
  const initialMonth = now.getMonth() + 1;

  const [financialYear, setFinancialYear] = useState(fyOptions[0].id);
  const [month, setMonth] = useState<number>(initialMonth);
  const initialBounds = computeMonthBounds(fyOptions[0].id, initialMonth);
  const [fromDate, setFromDate] = useState(initialBounds.fromDate);
  const [toDate, setToDate] = useState(initialBounds.toDate);

  const [loading, setLoading] = useState(false);
  const [suite, setSuite] = useState<any | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [activeReportKey, setActiveReportKey] = useState<string>("gstr1");
  const [downloadedKeys, setDownloadedKeys] = useState<Record<string, boolean>>({});
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);
  const [packagingZip, setPackagingZip] = useState(false);

  // GSTR-2B Reconciliation state
  const [reconciling, setReconciling] = useState(false);
  const [gstr2bResult, setGstr2bResult] = useState<any | null>(null);
  const [confirmedMap, setConfirmedMap] = useState<Record<string, boolean>>({});
  const [gstr2bFileName, setGstr2bFileName] = useState("");

  const handleMonthOrFyChange = (nextFy: string, nextMonth: number) => {
    setFinancialYear(nextFy);
    setMonth(nextMonth);
    const b = computeMonthBounds(nextFy, nextMonth);
    setFromDate(b.fromDate);
    setToDate(b.toDate);
  };

  const fetchSuite = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setErrorMsg("");
      try {
        const qs = new URLSearchParams({
          financialYear,
          month: String(month),
          fromDate,
          toDate,
        });
        if (refresh) qs.set("refresh", "1");
        const res = await apiFetch(`/api/zoho-vendor-bills-gst/gst/monthly?${qs.toString()}`);
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorMsg(d?.error || `Failed to load GST reports (${res.status})`);
          setSuite(null);
          return;
        }
        setSuite(d);
      } catch (e: any) {
        setErrorMsg(e?.message || "Network error loading GST reports");
      } finally {
        setLoading(false);
      }
    },
    [financialYear, month, fromDate, toDate]
  );

  useEffect(() => {
    fetchSuite(false);
  }, [fetchSuite]);

  const downloadBlob = async (url: string, filename: string, init?: RequestInit) => {
    const res = await apiFetch(url, init);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d?.error || `Download failed (${res.status})`);
    }
    const blob = await res.blob();
    const u = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(u);
  };

  const handleExportSingle = async (reportKey: string, format: "pdf" | "xlsx" | "csv") => {
    setExportingFormat(`${reportKey}:${format}`);
    try {
      const qs = new URLSearchParams({
        financialYear,
        month: String(month),
        fromDate,
        toDate,
        format,
      });
      const periodTag = `${suite?.period?.monthName || month}_${suite?.period?.calendarYear || ""}`;
      await downloadBlob(
        `/api/zoho-vendor-bills-gst/gst/monthly/${encodeURIComponent(reportKey)}/export?${qs.toString()}`,
        `${reportKey}_${periodTag}.${format}`
      );
      setDownloadedKeys((prev) => ({ ...prev, [reportKey]: true }));
      toast({ title: "Report Downloaded", description: `Exported ${reportKey.toUpperCase()} (${format.toUpperCase()})` });
    } catch (e: any) {
      toast({ title: "Export failed", description: e?.message || "Failed", variant: "destructive" });
    } finally {
      setExportingFormat(null);
    }
  };

  const handleDownloadPackageZip = async () => {
    setPackagingZip(true);
    try {
      const gstr2bRowsWithConfirm = gstr2bResult?.rows?.map((r: any) => ({
        ...r,
        confirmed: Boolean(confirmedMap[r.rowKey]),
      }));
      const res = await apiFetch(`/api/zoho-vendor-bills-gst/gst/monthly/package-zip`, {
        method: "POST",
        body: JSON.stringify({
          financialYear,
          month,
          fromDate,
          toDate,
          gstr2bReconcileRows: gstr2bRowsWithConfirm,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ title: "Package generation failed", description: d?.error || "Failed", variant: "destructive" });
        return;
      }
      await downloadBlob(
        `/api/zoho-vendor-bills-gst/downloads/${encodeURIComponent(d.downloadToken)}`,
        d.zipFilename || "GST_Reports_Package.zip"
      );
      setDownloadedKeys((prev) => ({
        ...prev,
        gstr1: true,
        gstr3b: true,
        "purchase-register": true,
        "itc-report": true,
        "gst-tax-summary": true,
        ...(d.gstr2bIncluded ? { "gstr2b-reconcile": true } : {}),
      }));
      toast({
        title: "Monthly GST Package Downloaded",
        description: d.zipFilename,
      });
    } catch (e: any) {
      toast({ title: "Package download failed", description: e?.message || "Error", variant: "destructive" });
    } finally {
      setPackagingZip(false);
    }
  };

  const handleGstr2bUpload = async (file: File) => {
    setReconciling(true);
    setGstr2bFileName(file.name);
    try {
      let parsedRows: any[] = [];
      if (file.name.toLowerCase().endsWith(".json")) {
        const text = await file.text();
        const json = JSON.parse(text);
        parsedRows = parseGstr2bJson(json);
      } else {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rawRows: any[] = XLSX.utils.sheet_to_json(ws, { defval: "" });
        parsedRows = rawRows
          .map((r) => ({
            gstin: String(r["GSTIN of supplier"] || r["GSTIN"] || r["gstin"] || r["Vendor GSTIN"] || "").trim(),
            vendorName: String(r["Trade/Legal name"] || r["Supplier Name"] || r["Vendor Name"] || r["vendorName"] || "-"),
            invoiceNumber: String(r["Invoice number"] || r["Invoice No"] || r["Bill Number"] || r["invoiceNumber"] || "").trim(),
            invoiceDate: String(r["Invoice Date"] || r["Date"] || r["invoiceDate"] || "").trim(),
            taxableAmount: Number(r["Taxable Value"] || r["Taxable Amount"] || r["taxableAmount"] || 0),
            cgst: Number(r["CGST"] || r["Central Tax"] || r["cgst"] || 0),
            sgst: Number(r["SGST"] || r["State/UT Tax"] || r["sgst"] || 0),
            igst: Number(r["IGST"] || r["Integrated Tax"] || r["igst"] || 0),
            cess: Number(r["Cess"] || r["cess"] || 0),
          }))
          .filter((r) => r.gstin || r.invoiceNumber);
      }

      if (parsedRows.length === 0) {
        toast({
          title: "No GSTR-2B rows detected",
          description: "Upload an official GST Portal GSTR-2B JSON or an Excel/CSV with GSTIN, Invoice Number, Taxable Value, CGST, SGST, IGST columns.",
          variant: "destructive",
        });
        return;
      }

      const res = await apiFetch("/api/zoho-vendor-bills-gst/gst/gstr2b/reconcile", {
        method: "POST",
        body: JSON.stringify({ financialYear, month, fromDate, toDate, rows: parsedRows }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ title: "Reconciliation failed", description: d?.error || "Failed", variant: "destructive" });
        return;
      }
      setGstr2bResult(d);
      setConfirmedMap({});
      toast({ title: "GSTR-2B Compared", description: `Compared ${parsedRows.length} GSTR-2B entries against Zoho Purchase Register.` });
    } catch (e: any) {
      toast({ title: "Could not parse GSTR-2B file", description: e?.message || "Invalid file", variant: "destructive" });
    } finally {
      setReconciling(false);
    }
  };

  const dash = suite?.dashboard;
  const activeReport = suite?.reports?.[activeReportKey];

  return (
    <div className="space-y-5">
      {/* Safeguard Notice */}
      <div className="flex items-start gap-2.5 bg-blue-50/70 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-950">
        <ShieldCheck className="h-4 w-4 text-blue-700 shrink-0 mt-0.5" />
        <div>
          <strong>GST Filing Safeguard:</strong> This module prepares validated monthly accounting reports and reconciliation sheets from Zoho Books. It never submits returns to GSTN, modifies Zoho transactions, or marks returns as filed.
        </div>
      </div>

      {/* Period Selection Bar */}
      <Card className="border border-border shadow-none">
        <CardHeader className="p-4 pb-3 border-b border-border flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <CardTitle className="text-sm font-bold">Monthly GST Period (Indian Financial Year: Apr–Mar)</CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Select Financial Year and Month to auto-populate reporting dates, or adjust From/To dates manually.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs gap-1.5 cursor-pointer"
              disabled={loading}
              onClick={() => fetchSuite(true)}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh from Zoho
            </Button>
            <Button
              size="sm"
              className="h-8 text-xs font-semibold gap-1.5 cursor-pointer"
              disabled={loading || packagingZip || !suite}
              onClick={handleDownloadPackageZip}
            >
              {packagingZip ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}
              Download Complete Monthly GST Package (.zip)
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
            <div className="space-y-1">
              <label className="text-xs font-semibold">Financial Year</label>
              <Select value={financialYear} onValueChange={(v) => handleMonthOrFyChange(v, month)}>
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
              <Select value={String(month)} onValueChange={(v) => handleMonthOrFyChange(financialYear, Number(v))}>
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
            <div className="space-y-1">
              <label className="text-xs font-semibold">GST Reporting Period</label>
              <div className="h-9 px-3 rounded-md border bg-muted/40 flex items-center text-xs font-semibold text-foreground">
                {suite?.period?.monthName || FY_MONTHS.find((m) => m.num === month)?.name} {suite?.period?.calendarYear || ""} ({suite?.period?.fyLabel || ""})
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {errorMsg && (
        <div className="p-4 rounded-lg border border-rose-200 bg-rose-50 text-rose-800 text-xs font-medium">
          {errorMsg}
        </div>
      )}

      {loading && !suite && (
        <div className="bg-card border border-border rounded-lg py-16 flex flex-col items-center gap-2">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
          <p className="text-xs text-muted-foreground">Compiling monthly GST reports from Zoho Books...</p>
        </div>
      )}

      {/* GST Report Dashboard */}
      {dash && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5">
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Vendor Bills</div>
              <div className="text-lg font-bold mt-0.5">{dash.totalVendorBills}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Purchase Taxable</div>
              <div className="text-sm font-bold mt-1 tabular-nums">{formatCurrency(dash.totalPurchaseTaxableValue)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Input CGST</div>
              <div className="text-sm font-bold text-emerald-700 mt-1 tabular-nums">{formatCurrency(dash.totalInputCgst)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Input SGST</div>
              <div className="text-sm font-bold text-emerald-700 mt-1 tabular-nums">{formatCurrency(dash.totalInputSgst)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Input IGST</div>
              <div className="text-sm font-bold text-emerald-700 mt-1 tabular-nums">{formatCurrency(dash.totalInputIgst)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Total Input GST</div>
              <div className="text-sm font-bold text-emerald-700 mt-1 tabular-nums">{formatCurrency(dash.totalInputGst)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">Total Output GST</div>
              <div className="text-sm font-bold text-blue-700 mt-1 tabular-nums">{formatCurrency(dash.totalOutputGst)}</div>
            </CardContent></Card>
            <Card className="border shadow-none"><CardContent className="p-3">
              <div className="text-[10px] uppercase font-semibold text-muted-foreground">GL Net Position</div>
              <div className="text-sm font-bold mt-1 tabular-nums">{formatCurrency(dash.glOutputGstNet - dash.glInputGstNet)}</div>
            </CardContent></Card>
          </div>

          {/* Warnings */}
          {dash.warnings?.length > 0 && (
            <div className="bg-amber-50/70 border border-amber-200 rounded-lg p-3 space-y-1 text-xs text-amber-900">
              {dash.warnings.map((w: string, i: number) => (
                <div key={i} className="flex items-start gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Report Status Matrix */}
          <Card className="border border-border shadow-none overflow-hidden">
            <div className="px-4 py-2.5 bg-muted/40 border-b border-border text-xs font-bold uppercase tracking-wider">
              Monthly GST Reports Status — {dash.month} {dash.calendarYear} ({dash.financialYear})
            </div>
            <div className="divide-y divide-border">
              {dash.reportStatuses.map((rs: any) => {
                const effStatus =
                  rs.key === "gstr2b-reconcile" && gstr2bResult
                    ? downloadedKeys[rs.key]
                      ? "Downloaded"
                      : "Generated"
                    : downloadedKeys[rs.key]
                    ? "Downloaded"
                    : rs.status;
                const badgeCls =
                  effStatus === "Downloaded" || effStatus === "Available"
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : effStatus === "Generated"
                    ? "bg-blue-50 text-blue-700 border-blue-200"
                    : "bg-amber-50 text-amber-700 border-amber-200";
                return (
                  <div
                    key={rs.key}
                    className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-muted/30 cursor-pointer ${
                      activeReportKey === rs.key ? "bg-primary/5" : ""
                    }`}
                    onClick={() => setActiveReportKey(rs.key)}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="font-semibold text-foreground">{rs.name}</span>
                      <Badge variant="outline" className={`text-[10px] ${badgeCls}`}>{effStatus}</Badge>
                      <span className="text-muted-foreground">{rs.detail}</span>
                    </div>
                    {rs.key !== "gstr2b-reconcile" && (
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <Button size="sm" variant="outline" className="h-7 text-[11px] px-2 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(rs.key, "pdf")}>PDF</Button>
                        <Button size="sm" variant="outline" className="h-7 text-[11px] px-2 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(rs.key, "xlsx")}>Excel</Button>
                        <Button size="sm" variant="outline" className="h-7 text-[11px] px-2 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(rs.key, "csv")}>CSV</Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </Card>

          {/* Report Selector Pills */}
          <div className="flex flex-wrap gap-1.5">
            {dash.reportStatuses.map((rs: any) => (
              <Button
                key={rs.key}
                size="sm"
                variant={activeReportKey === rs.key ? "default" : "outline"}
                className="h-8 text-xs cursor-pointer"
                onClick={() => setActiveReportKey(rs.key)}
              >
                {rs.name}
              </Button>
            ))}
          </div>

          {/* Active Report View (A–E) */}
          {activeReportKey !== "gstr2b-reconcile" && activeReport && (
            <Card className="border border-border shadow-none overflow-hidden">
              <div className="p-4 border-b border-border flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-foreground">{activeReport.title}</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">{activeReport.subtitle}</p>
                  <p className="text-[11px] text-blue-800 mt-1 flex items-center gap-1">
                    <Info className="h-3.5 w-3.5 shrink-0" />
                    {activeReport.sourceNote}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" variant="outline" className="h-8 text-xs gap-1 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(activeReportKey, "pdf")}>
                    <FileText className="h-3.5 w-3.5" /> PDF
                  </Button>
                  <Button size="sm" variant="outline" className="h-8 text-xs gap-1 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(activeReportKey, "xlsx")}>
                    <FileSpreadsheet className="h-3.5 w-3.5" /> Excel
                  </Button>
                  <Button size="sm" variant="outline" className="h-8 text-xs gap-1 cursor-pointer" disabled={Boolean(exportingFormat)} onClick={() => handleExportSingle(activeReportKey, "csv")}>
                    <FileDown className="h-3.5 w-3.5" /> CSV
                  </Button>
                </div>
              </div>

              {activeReportKey === "itc-report" && activeReport.summary && (
                <div className="px-4 py-2.5 bg-muted/20 border-b border-border flex flex-wrap gap-4 text-xs">
                  <span>Eligible ITC Bills: <strong className="text-emerald-700">{activeReport.summary.eligibleCount} ({formatCurrency(activeReport.summary.eligibleGst)})</strong></span>
                  <span>Incomplete GSTIN Bills: <strong className="text-amber-700">{activeReport.summary.incompleteCount} ({formatCurrency(activeReport.summary.incompleteGst)})</strong></span>
                  <span>Non-GST Bills: <strong>{activeReport.summary.ineligibleCount}</strong></span>
                  <span>GL ITC Reversals: <strong>{formatCurrency(activeReport.summary.itcReversalGl)}</strong></span>
                </div>
              )}

              <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
                <Table>
                  <TableHeader className="bg-muted/30 sticky top-0">
                    <TableRow>
                      <TableHead className="text-xs w-10 text-center">#</TableHead>
                      {activeReport.columns.map((c: any) => (
                        <TableHead
                          key={c.key}
                          className={`text-xs whitespace-nowrap ${c.format === "currency" || c.format === "number" ? "text-right" : "text-left"}`}
                        >
                          {c.header}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {activeReport.rows.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={activeReport.columns.length + 1} className="text-center py-10 text-xs text-muted-foreground">
                          No transactions recorded in Zoho Books for {dash.month} {dash.calendarYear}.
                        </TableCell>
                      </TableRow>
                    ) : (
                      activeReport.rows.map((row: any, idx: number) => (
                        <TableRow key={idx} className="text-xs">
                          <TableCell className="text-center text-muted-foreground">{idx + 1}</TableCell>
                          {activeReport.columns.map((c: any) => {
                            const v = row[c.key];
                            if (c.format === "currency") {
                              return <TableCell key={c.key} className="text-right tabular-nums font-medium">{formatCurrency(v)}</TableCell>;
                            }
                            if (c.format === "date") {
                              return <TableCell key={c.key} className="whitespace-nowrap text-muted-foreground">{formatDate(v)}</TableCell>;
                            }
                            if (c.format === "status") {
                              return <TableCell key={c.key}><Badge variant="outline" className="text-[10px] capitalize">{String(v || "-").replace(/_/g, " ")}</Badge></TableCell>;
                            }
                            return <TableCell key={c.key}>{v ?? "-"}</TableCell>;
                          })}
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* HSN/SAC Sub-table for GSTR-1 */}
              {activeReportKey === "gstr1" && activeReport.summary?.hsnSummary?.length > 0 && (
                <div className="border-t border-border">
                  <div className="px-4 py-2 bg-muted/40 text-xs font-bold uppercase tracking-wider">
                    HSN / SAC Outward Summary ({activeReport.summary.hsnSummary.length})
                  </div>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="text-xs">HSN / SAC</TableHead>
                          <TableHead className="text-xs">Description</TableHead>
                          <TableHead className="text-xs">Unit</TableHead>
                          <TableHead className="text-xs text-right">Qty</TableHead>
                          <TableHead className="text-xs text-right">Taxable</TableHead>
                          <TableHead className="text-xs text-right">CGST</TableHead>
                          <TableHead className="text-xs text-right">SGST</TableHead>
                          <TableHead className="text-xs text-right">IGST</TableHead>
                          <TableHead className="text-xs text-right">Total Value</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {activeReport.summary.hsnSummary.map((h: any, i: number) => (
                          <TableRow key={i} className="text-xs">
                            <TableCell className="font-semibold">{h.hsn_sac}</TableCell>
                            <TableCell>{h.description}</TableCell>
                            <TableCell>{h.unit}</TableCell>
                            <TableCell className="text-right tabular-nums">{h.quantity}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCurrency(h.taxableAmount)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCurrency(h.cgst)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCurrency(h.sgst)}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatCurrency(h.igst)}</TableCell>
                            <TableCell className="text-right tabular-nums font-semibold">{formatCurrency(h.totalValue)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </Card>
          )}

          {/* F. GSTR-2B Reconciliation Support */}
          {activeReportKey === "gstr2b-reconcile" && (
            <Card className="border border-border shadow-none overflow-hidden">
              <CardHeader className="p-4 pb-3 border-b border-border">
                <CardTitle className="text-sm font-bold">F. GSTR-2B Reconciliation Support</CardTitle>
                <p className="text-xs text-muted-foreground">
                  Zoho Books public API does not expose live GSTN GSTR-2B retrieval. Upload your downloaded GSTR-2B JSON (GST Portal) or Excel/CSV file to compare against Zoho Books Purchase Register for {dash.month} {dash.calendarYear}. Matches require manual confirmation.
                </p>
              </CardHeader>
              <CardContent className="p-4 space-y-4">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-2 px-3.5 py-2 rounded-md border border-dashed border-primary/50 bg-primary/5 text-xs font-semibold text-primary cursor-pointer hover:bg-primary/10">
                    {reconciling ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                    <span>{gstr2bFileName ? `Uploaded: ${gstr2bFileName} (Upload another)` : "Upload GSTR-2B JSON / Excel / CSV"}</span>
                    <input
                      type="file"
                      accept=".json,.xlsx,.xls,.csv"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleGstr2bUpload(f);
                      }}
                    />
                  </label>
                </div>

                {gstr2bResult && (
                  <>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
                      <div className="border rounded p-2.5"><div className="text-[10px] text-muted-foreground uppercase">Matched (Pending Confirm)</div><div className="text-base font-bold text-emerald-700">{gstr2bResult.summary.matchedPendingConfirmation}</div></div>
                      <div className="border rounded p-2.5"><div className="text-[10px] text-muted-foreground uppercase">Mismatches</div><div className="text-base font-bold text-amber-700">{gstr2bResult.summary.mismatched}</div></div>
                      <div className="border rounded p-2.5"><div className="text-[10px] text-muted-foreground uppercase">Missing in Zoho</div><div className="text-base font-bold text-rose-700">{gstr2bResult.summary.missingInZoho}</div></div>
                      <div className="border rounded p-2.5"><div className="text-[10px] text-muted-foreground uppercase">Missing in GSTR-2B</div><div className="text-base font-bold text-blue-700">{gstr2bResult.summary.missingInGstr2b}</div></div>
                      <div className="border rounded p-2.5"><div className="text-[10px] text-muted-foreground uppercase">Manually Confirmed</div><div className="text-base font-bold">{Object.values(confirmedMap).filter(Boolean).length}</div></div>
                    </div>

                    <div className="overflow-x-auto border rounded-md max-h-[450px] overflow-y-auto">
                      <Table>
                        <TableHeader className="bg-muted/30">
                          <TableRow>
                            <TableHead className="text-xs w-12 text-center">Confirm</TableHead>
                            <TableHead className="text-xs">Status</TableHead>
                            <TableHead className="text-xs">2B GSTIN / Inv #</TableHead>
                            <TableHead className="text-xs text-right">2B Tax</TableHead>
                            <TableHead className="text-xs">Zoho Bill # / Vendor</TableHead>
                            <TableHead className="text-xs text-right">Zoho Tax</TableHead>
                            <TableHead className="text-xs text-right">Tax Diff</TableHead>
                            <TableHead className="text-xs">Differences</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {gstr2bResult.rows.map((r: any) => (
                            <TableRow key={r.rowKey} className="text-xs">
                              <TableCell className="text-center">
                                <Checkbox
                                  checked={Boolean(confirmedMap[r.rowKey])}
                                  onCheckedChange={(chk) =>
                                    setConfirmedMap((prev) => ({ ...prev, [r.rowKey]: Boolean(chk) }))
                                  }
                                />
                              </TableCell>
                              <TableCell>
                                <Badge
                                  variant="outline"
                                  className={`text-[10px] ${
                                    confirmedMap[r.rowKey]
                                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                      : r.status === "Mismatch"
                                      ? "bg-amber-50 text-amber-700 border-amber-200"
                                      : r.status.startsWith("Missing")
                                      ? "bg-rose-50 text-rose-700 border-rose-200"
                                      : "bg-blue-50 text-blue-700 border-blue-200"
                                  }`}
                                >
                                  {confirmedMap[r.rowKey] ? "Confirmed" : r.status}
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <div className="font-medium">{r.gstr2bInvNo}</div>
                                <div className="text-[10px] text-muted-foreground">{r.gstr2bGstin} • {r.gstr2bDate}</div>
                              </TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(r.gstr2bTax)}</TableCell>
                              <TableCell>
                                <div className="font-medium">{r.zohoBillNo}</div>
                                <div className="text-[10px] text-muted-foreground">{r.zohoVendor} • {r.zohoDate}</div>
                              </TableCell>
                              <TableCell className="text-right tabular-nums">{formatCurrency(r.zohoTax)}</TableCell>
                              <TableCell className="text-right tabular-nums font-semibold">{formatCurrency(r.taxDiff)}</TableCell>
                              <TableCell className="text-[11px] text-muted-foreground max-w-xs">{r.differences.join("; ")}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
