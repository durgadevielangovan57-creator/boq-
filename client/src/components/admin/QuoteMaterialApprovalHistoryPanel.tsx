import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns";
import { CheckCircle2, ChevronDown, ChevronUp, FileSpreadsheet, Loader2, RefreshCw, Search, XCircle } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getJSON } from "@/lib/api";

interface QuoteHistoryRow {
  id: string;
  source: string;
  status: "approved" | "rejected" | "pending";
  material_id: string | null;
  material_name: string | null;
  material_code: string | null;
  unit: string | null;
  shop_name: string | null;
  quote_number: string | null;
  quote_title: string | null;
  quote_vendor_name: string | null;
  previous_rate: number | string | null;
  requested_rate: number | string | null;
  submitted_by_name: string | null;
  submitted_at: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  approval_reason: string | null;
}

const inr = (v: number | string | null | undefined) => {
  if (v === null || v === undefined || v === "") return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const fmtDate = (d: string | null | undefined) => {
  if (!d) return "—";
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? "—" : format(dt, "dd MMM yyyy, HH:mm");
};

const SOURCE_LABEL: Record<string, string> = {
  quote_rate_update: "Rate Update",
  quote_shop_material: "New Shop Rate",
  quote_new_material: "New Material",
};

export function QuoteMaterialApprovalHistoryPanel({
  materialId,
  defaultOpen = false,
}: {
  materialId?: string | number;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen || !!materialId);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<QuoteHistoryRow[]>([]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"all" | "approved" | "rejected" | "pending">("all");

  const load = useCallback(async () => {
    if (!open) return;
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (materialId) qs.set("materialId", String(materialId));
      if (status !== "all") qs.set("status", status);
      if (search.trim()) qs.set("search", search.trim());
      const data: any = await getJSON(`/api/quote-material-approvals/history?${qs.toString()}`);
      setRows(Array.isArray(data?.history) ? data.history : []);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [open, materialId, status, search]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  if (materialId) {
    // Compact embedded mode inside AllMaterialsSplitView -> Audit / Approval History tab
    return (
      <div className="space-y-3" data-testid="quote-material-approval-history">
        <div className="flex items-center justify-between">
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
            From Quote — Rate &amp; Material Approval History
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={load} className="h-7 px-2 text-xs gap-1">
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} /> Refresh
          </Button>
        </div>
        {loading ? (
          <p className="text-xs text-slate-400">Loading quote approval history…</p>
        ) : rows.length === 0 ? (
          <p className="text-xs text-slate-400">No quote-based rate or material approvals recorded for this material.</p>
        ) : (
          <div className="border rounded-md overflow-x-auto bg-white">
            <Table>
              <TableHeader className="bg-slate-50">
                <TableRow className="text-[11px]">
                  <TableHead>Quote Ref</TableHead>
                  <TableHead>Vendor / Shop</TableHead>
                  <TableHead className="text-right">Previous Rate</TableHead>
                  <TableHead className="text-right">Requested / Approved</TableHead>
                  <TableHead>Submitted By</TableHead>
                  <TableHead>Decision</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.id} className="text-xs">
                    <TableCell>
                      <div className="font-medium">{r.quote_number || "—"}</div>
                      <div className="text-[11px] text-slate-500">{SOURCE_LABEL[r.source] || "From Quote"}</div>
                    </TableCell>
                    <TableCell>
                      <div>{r.quote_vendor_name || "—"}</div>
                      <div className="text-[11px] text-slate-500">{r.shop_name || "—"}</div>
                    </TableCell>
                    <TableCell className="text-right text-slate-500">{inr(r.previous_rate)}</TableCell>
                    <TableCell className="text-right font-semibold">{inr(r.requested_rate)}</TableCell>
                    <TableCell>
                      <div>{r.submitted_by_name || "—"}</div>
                      <div className="text-[11px] text-slate-400">{fmtDate(r.submitted_at)}</div>
                    </TableCell>
                    <TableCell>
                      {r.status === "approved" ? (
                        <div>
                          <Badge className="bg-emerald-100 text-emerald-800 border-emerald-200 text-[10px]">Approved</Badge>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {r.approved_by_name || "—"} • {fmtDate(r.approved_at)}
                          </div>
                        </div>
                      ) : r.status === "rejected" ? (
                        <div>
                          <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200 text-[10px]">Rejected</Badge>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {r.approved_by_name || "—"} • {fmtDate(r.approved_at)}
                          </div>
                          {r.approval_reason && <div className="text-[11px] text-red-600">{r.approval_reason}</div>}
                        </div>
                      ) : (
                        <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-200 text-[10px]">Pending</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    );
  }

  // Collapsible card mode inside Materials section
  return (
    <Card className="p-4 border-emerald-200/70">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-md bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-700">
            <FileSpreadsheet className="h-4 w-4" />
          </div>
          <div>
            <p className="font-semibold text-sm text-slate-900">Quote Rate &amp; New Material Approval History</p>
            <p className="text-xs text-muted-foreground">
              Audit log of vendor-quoted rates &amp; new materials submitted from Quotes, approved or rejected
            </p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen((v) => !v)} className="h-8 gap-1.5">
          {open ? "Hide" : "View History"}
          {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </Button>
      </div>

      {open && (
        <div className="mt-4 space-y-3 border-t pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="h-4 w-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search material, quote #, vendor, shop, employee…"
                className="pl-8 h-9"
              />
            </div>
            <Select value={status} onValueChange={(v: any) => setStatus(v)}>
              <SelectTrigger className="w-[170px] h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Approved &amp; Rejected</SelectItem>
                <SelectItem value="approved">Approved Only</SelectItem>
                <SelectItem value="rejected">Rejected Only</SelectItem>
                <SelectItem value="pending">Pending Only</SelectItem>
              </SelectContent>
            </Select>
            <Button type="button" variant="outline" size="sm" onClick={load} className="h-9 gap-1.5">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
            </Button>
          </div>

          {loading ? (
            <div className="py-8 flex justify-center text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              No quote material approval history found matching these filters.
            </p>
          ) : (
            <div className="border rounded-md overflow-x-auto">
              <Table>
                <TableHeader className="bg-slate-50">
                  <TableRow>
                    <TableHead>Material</TableHead>
                    <TableHead>Quote Ref</TableHead>
                    <TableHead>Vendor / Shop</TableHead>
                    <TableHead className="text-right">Previous Rate</TableHead>
                    <TableHead className="text-right">Approved / Req Rate</TableHead>
                    <TableHead>Submitted By</TableHead>
                    <TableHead>Approved / Rejected By</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <div className="font-medium text-sm">{r.material_name || "—"}</div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <Badge variant="outline" className="text-[10px] border-emerald-300 bg-emerald-50 text-emerald-800 px-1.5 py-0">
                            From Quote • {SOURCE_LABEL[r.source] || "Quote"}
                          </Badge>
                          {r.unit && <span className="text-xs text-muted-foreground">({r.unit})</span>}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="font-medium">{r.quote_number || "—"}</div>
                        {r.quote_title && <div className="text-muted-foreground truncate max-w-[160px]">{r.quote_title}</div>}
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="font-medium">{r.quote_vendor_name || "—"}</div>
                        <div className="text-muted-foreground">Shop: {r.shop_name || "—"}</div>
                      </TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">{inr(r.previous_rate)}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">
                        {inr(r.requested_rate)}
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="font-medium">{r.submitted_by_name || "—"}</div>
                        <div className="text-muted-foreground">{fmtDate(r.submitted_at)}</div>
                      </TableCell>
                      <TableCell className="text-xs">
                        {r.status === "approved" ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                              <CheckCircle2 className="h-3.5 w-3.5" /> Approved
                            </span>
                            <div>{r.approved_by_name || "—"}</div>
                            <div className="text-muted-foreground">{fmtDate(r.approved_at)}</div>
                          </div>
                        ) : r.status === "rejected" ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 text-red-700 font-semibold">
                              <XCircle className="h-3.5 w-3.5" /> Rejected
                            </span>
                            <div>{r.approved_by_name || "—"}</div>
                            <div className="text-muted-foreground">{fmtDate(r.approved_at)}</div>
                            {r.approval_reason && <div className="text-red-600">{r.approval_reason}</div>}
                          </div>
                        ) : (
                          <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-200 text-[10px]">
                            Pending
                          </Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
