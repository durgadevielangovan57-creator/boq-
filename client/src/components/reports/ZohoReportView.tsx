import React from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Info,
  Lock,
  RefreshCw,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { ColumnDef, formatCurrency, formatDate } from "@/lib/reportsExport";

export interface SummaryCardData {
  label: string;
  value: number | string;
  format?: "currency" | "number" | "percentage" | "text";
  subtext?: string;
  tone?: "default" | "positive" | "negative" | "warning" | "info";
}

export interface ZohoReportPayload {
  reportId: string;
  title: string;
  description: string;
  sourceType: "zoho_api" | "zoho_derived" | "boq_local" | "unavailable";
  sourceLabel: string;
  dateWindow?: { fromDate: string; toDate: string; label: string };
  fetchedAt?: string;
  cached?: boolean;
  columns: ColumnDef[];
  summaryCards: SummaryCardData[];
  records: any[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  hierarchical?: boolean;
  note?: string;
  unavailable?: boolean;
  unavailableReason?: string;
  error?: string;
}

interface ZohoReportViewProps {
  data: ZohoReportPayload | null;
  loading: boolean;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (key: string) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onRetry: () => void;
  onNavigateToReport?: (reportId: string) => void;
}

function StatusPill({ value }: { value: any }) {
  const s = String(value || "").toLowerCase();
  const label = String(value || "-").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  if (["paid", "closed", "active", "approved", "received", "invoiced", "completed", "published", "billed"].includes(s)) {
    return <Badge variant="outline" className="text-[11px] bg-emerald-50 text-emerald-700 border-emerald-200 font-medium">{label}</Badge>;
  }
  if (["overdue", "void", "rejected", "declined", "cancelled"].includes(s)) {
    return <Badge variant="outline" className="text-[11px] bg-rose-50 text-rose-700 border-rose-200 font-medium">{label}</Badge>;
  }
  if (["partially_paid", "pending_approval", "pending"].includes(s)) {
    return <Badge variant="outline" className="text-[11px] bg-amber-50 text-amber-700 border-amber-200 font-medium">{label}</Badge>;
  }
  if (["sent", "open", "ordered", "accepted"].includes(s)) {
    return <Badge variant="outline" className="text-[11px] bg-blue-50 text-blue-700 border-blue-200 font-medium">{label}</Badge>;
  }
  return <Badge variant="outline" className="text-[11px] bg-slate-50 text-slate-600 border-slate-200 font-medium">{label}</Badge>;
}

function renderCell(col: ColumnDef, row: any) {
  const val = row[col.key];
  if (val === null || val === undefined || val === "") {
    return <span className="text-muted-foreground">-</span>;
  }

  if (col.format === "currency") {
    const n = Number(val);
    const neg = Number.isFinite(n) && n < 0;
    return (
      <span className={`tabular-nums font-medium ${neg ? "text-rose-600" : "text-foreground"}`}>
        {formatCurrency(val)}
      </span>
    );
  }
  if (col.format === "number") {
    const n = Number(val);
    return (
      <span className="tabular-nums">
        {Number.isFinite(n) ? n.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : String(val)}
      </span>
    );
  }
  if (col.format === "percentage") {
    return <span className="tabular-nums">{val}%</span>;
  }
  if (col.format === "date") {
    return <span className="whitespace-nowrap text-muted-foreground">{formatDate(val)}</span>;
  }
  if (col.format === "status") {
    return <StatusPill value={val} />;
  }
  return <span>{String(val)}</span>;
}

function toneClass(tone?: SummaryCardData["tone"]) {
  switch (tone) {
    case "positive":
      return "text-emerald-700";
    case "negative":
      return "text-rose-700";
    case "warning":
      return "text-amber-700";
    case "info":
      return "text-blue-700";
    default:
      return "text-foreground";
  }
}

export function ZohoReportView({
  data,
  loading,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
  onPageSizeChange,
  onRetry,
  onNavigateToReport,
}: ZohoReportViewProps) {
  if (loading && !data) {
    return (
      <div className="bg-card border border-border rounded-lg py-20 flex flex-col items-center justify-center gap-3">
        <div className="w-7 h-7 border-2 border-primary border-t-transparent rounded-full animate-spin" />
        <p className="text-xs text-muted-foreground font-medium">
          Retrieving financial data from Zoho Books...
        </p>
      </div>
    );
  }

  if (data?.error) {
    return (
      <div className="bg-card border border-rose-200 rounded-lg p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <AlertCircle className="h-5 w-5 text-rose-600 shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-bold text-foreground">Unable to load report</h3>
            <p className="text-xs text-muted-foreground mt-1">{data.error}</p>
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry} className="gap-1.5 text-xs cursor-pointer">
          <RefreshCw className="h-3.5 w-3.5" /> Retry
        </Button>
      </div>
    );
  }

  if (!data) return null;

  if (data.unavailable) {
    return (
      <div className="bg-card border border-amber-200 rounded-lg p-8 max-w-2xl mx-auto text-center space-y-4">
        <div className="w-12 h-12 rounded-full bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto">
          <Lock className="h-5 w-5" />
        </div>
        <div className="space-y-1.5">
          <Badge variant="outline" className="text-[11px] border-amber-200 bg-amber-50 text-amber-700">
            Not Exposed by Connected Zoho Books API
          </Badge>
          <h3 className="text-base font-bold text-foreground">{data.title}</h3>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {data.unavailableReason || data.description}
          </p>
        </div>
        {onNavigateToReport && (
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            {data.reportId.startsWith("gstr") ? (
              <>
                <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={() => onNavigateToReport("gst-summary")}>
                  Open GST Summary
                </Button>
                <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={() => onNavigateToReport("tax-summary")}>
                  Open Tax Summary
                </Button>
                <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={() => onNavigateToReport("tax-liability")}>
                  Open Tax Liability
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={() => onNavigateToReport("general-ledger")}>
                  Open General Ledger
                </Button>
                <Button size="sm" variant="outline" className="text-xs cursor-pointer" onClick={() => onNavigateToReport("journals")}>
                  Open Journals
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  const { summaryCards = [], columns = [], records = [], pagination } = data;
  const page = pagination?.page || 1;
  const pageSize = pagination?.pageSize || 25;
  const total = pagination?.total ?? records.length;
  const totalPages = pagination?.totalPages || 1;

  return (
    <div className={`space-y-4 transition-opacity ${loading ? "opacity-60" : "opacity-100"}`}>
      {/* Summary KPI Strip */}
      {summaryCards.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {summaryCards.map((card, i) => {
            const formatted =
              card.format === "currency"
                ? formatCurrency(card.value)
                : card.format === "number"
                ? Number(card.value || 0).toLocaleString("en-IN")
                : String(card.value ?? "-");
            return (
              <Card key={i} className="border border-border bg-card shadow-none">
                <CardContent className="p-3.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {card.label}
                  </div>
                  <div className={`text-lg font-bold mt-1 tabular-nums ${toneClass(card.tone)}`}>
                    {formatted}
                  </div>
                  {card.subtext && (
                    <div className="text-[11px] text-muted-foreground mt-0.5">{card.subtext}</div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Accounting / Source Note */}
      {data.note && (
        <div className="flex items-start gap-2.5 bg-blue-50/70 border border-blue-200/80 text-blue-900 rounded-lg px-3.5 py-2.5 text-xs">
          <Info className="h-4 w-4 text-blue-600 shrink-0 mt-0.5" />
          <span>{data.note}</span>
        </div>
      )}

      {/* Main Data Table */}
      <Card className="border border-border bg-card shadow-none overflow-hidden">
        <div className="px-4 py-2.5 border-b border-border bg-muted/30 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-[10px] font-medium bg-background">
              {data.sourceLabel}
            </Badge>
            <span className="text-muted-foreground">
              {total.toLocaleString("en-IN")} {total === 1 ? "record" : "records"}
            </span>
          </div>
          {!data.hierarchical && (
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Rows per page:</span>
              <Select
                value={String(pageSize)}
                onValueChange={(v) => onPageSizeChange(Number(v))}
              >
                <SelectTrigger className="h-7 w-[72px] text-xs bg-background">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25" className="text-xs">25</SelectItem>
                  <SelectItem value="50" className="text-xs">50</SelectItem>
                  <SelectItem value="100" className="text-xs">100</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
        </div>

        <div className="overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/40">
              <TableRow>
                {!data.hierarchical && (
                  <TableHead className="w-12 text-center text-xs font-semibold">#</TableHead>
                )}
                {columns.map((col) => {
                  const isNumeric = col.align === "right" || col.format === "currency" || col.format === "number" || col.format === "percentage";
                  const isCenter = col.align === "center" || col.format === "status";
                  const isSorted = sortBy === col.key;
                  return (
                    <TableHead
                      key={col.key}
                      onClick={!data.hierarchical ? () => onSortChange(col.key) : undefined}
                      className={`text-xs font-semibold whitespace-nowrap ${
                        !data.hierarchical ? "cursor-pointer hover:text-primary select-none" : ""
                      } ${isNumeric ? "text-right" : isCenter ? "text-center" : "text-left"}`}
                    >
                      <div
                        className={`inline-flex items-center gap-1 ${
                          isNumeric ? "justify-end" : isCenter ? "justify-center" : "justify-start"
                        }`}
                      >
                        <span>{col.header}</span>
                        {!data.hierarchical && (
                          isSorted ? (
                            sortDir === "asc" ? (
                              <ArrowUp className="h-3 w-3 text-primary" />
                            ) : (
                              <ArrowDown className="h-3 w-3 text-primary" />
                            )
                          ) : (
                            <ArrowUpDown className="h-3 w-3 opacity-40" />
                          )
                        )}
                      </div>
                    </TableHead>
                  );
                })}
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={columns.length + (data.hierarchical ? 0 : 1)}
                    className="text-center py-14 text-xs text-muted-foreground"
                  >
                    <p className="font-semibold text-foreground text-sm mb-1">
                      No records found for this period or filter
                    </p>
                    <p>
                      Try selecting a wider Financial Year / Date Range or clearing active search filters.
                    </p>
                  </TableCell>
                </TableRow>
              ) : data.hierarchical ? (
                records.map((row, idx) => {
                  const depth = Number(row.depth || 0);
                  const isSection = row.row_type === "section";
                  const isTotal = row.row_type === "total";
                  const isSubtotal = row.row_type === "subtotal";
                  return (
                    <TableRow
                      key={row.id || idx}
                      className={`text-xs ${
                        isTotal
                          ? "bg-muted/60 font-bold border-t-2 border-border"
                          : isSection
                          ? "bg-muted/30 font-bold"
                          : isSubtotal
                          ? "bg-muted/20 font-semibold"
                          : "hover:bg-muted/20"
                      }`}
                    >
                      {columns.map((col, cIdx) => {
                        const isNumeric = col.align === "right" || col.format === "currency" || col.format === "number";
                        return (
                          <TableCell
                            key={col.key}
                            className={`${isNumeric ? "text-right" : "text-left"}`}
                            style={cIdx === 0 ? { paddingLeft: `${16 + depth * 18}px` } : undefined}
                          >
                            {col.format === "currency" && isSection && row[col.key] === 0
                              ? ""
                              : renderCell(col, row)}
                          </TableCell>
                        );
                      })}
                    </TableRow>
                  );
                })
              ) : (
                records.map((row, idx) => (
                  <TableRow key={row.id || row.invoice_id || row.bill_id || idx} className="hover:bg-muted/30 text-xs">
                    <TableCell className="text-center text-muted-foreground tabular-nums">
                      {(page - 1) * pageSize + idx + 1}
                    </TableCell>
                    {columns.map((col) => {
                      const isNumeric = col.align === "right" || col.format === "currency" || col.format === "number" || col.format === "percentage";
                      const isCenter = col.align === "center" || col.format === "status";
                      return (
                        <TableCell
                          key={col.key}
                          className={`${isNumeric ? "text-right" : isCenter ? "text-center" : "text-left"}`}
                        >
                          {renderCell(col, row)}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {/* Server-Side Pagination Footer */}
        {!data.hierarchical && total > pageSize && (
          <div className="px-4 py-3 border-t border-border flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Showing {((page - 1) * pageSize + 1).toLocaleString("en-IN")} to{" "}
              {Math.min(page * pageSize, total).toLocaleString("en-IN")} of{" "}
              {total.toLocaleString("en-IN")} records
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs cursor-pointer"
                disabled={page <= 1 || loading}
                onClick={() => onPageChange(page - 1)}
              >
                Previous
              </Button>
              <span className="px-2 font-semibold text-foreground">
                Page {page} of {totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs cursor-pointer"
                disabled={page >= totalPages || loading}
                onClick={() => onPageChange(page + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
