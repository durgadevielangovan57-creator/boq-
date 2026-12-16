import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useRoute } from "wouter";
import { Layout } from "@/components/layout/Layout";
import { ReportsHeader, FilterState, OptionItem } from "@/components/reports/ReportsHeader";
import { ReportsCatalog, ALL_REPORTS_LIST } from "@/components/reports/ReportsCatalog";
import { ZohoReportView, ZohoReportPayload } from "@/components/reports/ZohoReportView";
import { ExecutiveSummaryReport } from "@/components/reports/ExecutiveSummaryReport";
import { BudgetVsActualReport } from "@/components/reports/BudgetVsActualReport";
import { PurchaseOrdersReport } from "@/components/reports/PurchaseOrdersReport";
import { VendorSpendReport } from "@/components/reports/VendorSpendReport";
import { GenericTableReport, SummaryCardItem } from "@/components/reports/GenericTableReport";
import {
  ColumnDef,
  exportToCsv,
  exportToExcel,
  exportToPdf,
  formatCompactCurrency,
  formatCurrency,
  printReport,
} from "@/lib/reportsExport";
import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useData } from "@/lib/store";
import apiFetch from "@/lib/api";

const INITIAL_FILTERS: FilterState = {
  dateRange: "this_fy",
  startDate: "",
  endDate: "",
  financialYear: "all",
  projectId: "all",
  customerId: "all",
  vendorId: "all",
  itemId: "all",
  status: "all",
  gstType: "all",
  branchId: "all",
  search: "",
};

const BOQ_ENDPOINT_MAP: Record<string, string> = {
  "executive-summary": "/api/reports/dashboard-summary",
  "budget-vs-actual": "/api/reports/financial/budget-vs-actual",
  "project-bills": "/api/reports/financial/project-bills",
  "po-register": "/api/reports/procurement/purchase-orders",
  "vendor-spend": "/api/reports/procurement/vendor-spend",
  "rate-savings": "/api/reports/procurement/rate-savings",
  "po-requests-pipeline": "/api/reports/procurement/po-requests",
  "projects-portfolio": "/api/reports/projects/performance",
  "materials-catalog": "/api/reports/materials/catalog-and-spend",
  "client-proposals": "/api/reports/sales/proposals",
  "site-progress": "/api/reports/site/progress",
  "audit-trail": "/api/reports/audit/activity",
};

export default function Reports() {
  const [, setLocation] = useLocation();
  const [, params] = useRoute<{ reportId: string }>("/reports/:reportId");
  const { user } = useData();
  const isAdminOrSoftware = user?.role === "admin" || user?.role === "software_team";

  const currentReportId = params?.reportId || null;
  const activeReport = useMemo(
    () => ALL_REPORTS_LIST.find((r) => r.id === currentReportId),
    [currentReportId]
  );

  const [filters, setFilters] = useState<FilterState>(INITIAL_FILTERS);
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(25);
  const [sortBy, setSortBy] = useState<string>("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  // Master metadata
  const [projects, setProjects] = useState<OptionItem[]>([]);
  const [boqVendors, setBoqVendors] = useState<OptionItem[]>([]);
  const [financialYears, setFinancialYears] = useState<{ id: string; label: string }[]>([]);
  const [zohoMeta, setZohoMeta] = useState<{
    connected?: boolean;
    organization?: any;
    customers: OptionItem[];
    vendors: OptionItem[];
    items: OptionItem[];
    branches: OptionItem[];
  }>({ customers: [], vendors: [], items: [], branches: [] });

  // Report payload
  const [reportData, setReportData] = useState<any>(null);
  const [loadingData, setLoadingData] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);

  const loadMetadata = useCallback(async (refresh = false) => {
    try {
      const [localRes, zohoRes] = await Promise.all([
        apiFetch("/api/reports/filters"),
        apiFetch(`/api/reports/zoho/capabilities${refresh ? "?refresh=1" : ""}`),
      ]);
      if (localRes.ok) {
        const d = await localRes.json();
        setProjects(
          (d.projects || []).map((p: any) => ({
            id: String(p.id),
            name: String(p.name || ""),
            sub: p.client ? `Client: ${p.client}` : undefined,
          }))
        );
        setBoqVendors(
          (d.vendors || []).map((v: any) => ({
            id: String(v.id),
            name: String(v.name || ""),
            sub: v.city || undefined,
          }))
        );
        setFinancialYears(d.financialYears || []);
      }
      if (zohoRes.ok) {
        const z = await zohoRes.json();
        setZohoMeta({
          connected: z.connected,
          organization: z.organization,
          customers: (z.customers || []).map((c: any) => ({
            id: String(c.id),
            name: String(c.name || ""),
            sub: c.gstin ? `GSTIN: ${c.gstin}` : undefined,
          })),
          vendors: (z.vendors || []).map((v: any) => ({
            id: String(v.id),
            name: String(v.name || ""),
            sub: v.gstin ? `GSTIN: ${v.gstin}` : undefined,
          })),
          items: (z.items || []).map((i: any) => ({
            id: String(i.id),
            name: String(i.name || ""),
            sub: i.sku ? `SKU: ${i.sku}` : undefined,
          })),
          branches: (z.branches || []).map((b: any) => ({
            id: String(b.id),
            name: String(b.name || ""),
          })),
        });
      }
    } catch (e) {
      console.warn("Failed to load report metadata:", e);
    }
  }, []);

  useEffect(() => {
    if (isAdminOrSoftware) {
      loadMetadata(false);
    }
  }, [isAdminOrSoftware, loadMetadata]);

  // Reset pagination & report-specific defaults when switching reports
  useEffect(() => {
    setPage(1);
    setSortBy("");
    setSortDir("desc");
    setReportData(null);
    setFilters((prev) => ({
      ...INITIAL_FILTERS,
      dateRange: activeReport?.defaultDateRange || prev.dateRange || "this_fy",
    }));
  }, [currentReportId]);

  const buildQueryParams = useCallback(
    (opts?: { exportAll?: boolean; refresh?: boolean }) => {
      const q = new URLSearchParams({
        dateRange: filters.dateRange,
        startDate: filters.startDate,
        endDate: filters.endDate,
        financialYear: filters.financialYear,
        projectId: filters.projectId,
        customerId: filters.customerId,
        vendorId: filters.vendorId,
        itemId: filters.itemId,
        status: filters.status,
        gstType: filters.gstType,
        branchId: filters.branchId,
        search: filters.search,
        page: String(page),
        pageSize: String(pageSize),
      });
      if (sortBy) {
        q.set("sortBy", sortBy);
        q.set("sortDir", sortDir);
      }
      if (opts?.exportAll) q.set("export", "all");
      if (opts?.refresh) q.set("refresh", "1");
      return q;
    },
    [filters, page, pageSize, sortBy, sortDir]
  );

  const getEndpointForReport = useCallback(
    (reportId: string, qParams: URLSearchParams) => {
      const rep = ALL_REPORTS_LIST.find((r) => r.id === reportId);
      if (!rep) return `/api/reports/zoho/${encodeURIComponent(reportId)}?${qParams.toString()}`;
      if (rep.kind === "boq_local" && BOQ_ENDPOINT_MAP[reportId]) {
        return `${BOQ_ENDPOINT_MAP[reportId]}?${qParams.toString()}`;
      }
      return `/api/reports/zoho/${encodeURIComponent(reportId)}?${qParams.toString()}`;
    },
    []
  );

  const fetchReportData = useCallback(
    async (refresh = false) => {
      if (!currentReportId) return;
      setLoadingData(true);
      try {
        const q = buildQueryParams({ refresh });
        const endpoint = getEndpointForReport(currentReportId, q);
        const res = await apiFetch(endpoint);
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          setReportData(data);
        } else {
          setReportData({
            records: [],
            error: data?.error || data?.message || `Failed to load report (${res.status})`,
          });
        }
      } catch (e: any) {
        setReportData({
          records: [],
          error: e?.message || "Network error while loading report",
        });
      } finally {
        setLoadingData(false);
      }
    },
    [currentReportId, buildQueryParams, getEndpointForReport]
  );

  useEffect(() => {
    if (currentReportId && isAdminOrSoftware) {
      fetchReportData(false);
    }
  }, [currentReportId, isAdminOrSoftware, fetchReportData]);

  const handleSelectReport = (reportId: string) => {
    setLocation(`/reports/${reportId}`);
  };

  const handleBackToCatalog = () => {
    setLocation("/reports");
  };

  const handleFilterChange = (updates: Partial<FilterState>) => {
    setPage(1);
    setFilters((prev) => ({ ...prev, ...updates }));
  };

  const handleResetFilters = () => {
    setPage(1);
    setFilters({
      ...INITIAL_FILTERS,
      dateRange: activeReport?.defaultDateRange || "this_fy",
    });
  };

  const handleSortChange = (key: string) => {
    setPage(1);
    if (sortBy === key) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(key);
      setSortDir("desc");
    }
  };

  // BOQ columns (for BOQ local reports)
  const getBoqReportColumns = (): ColumnDef[] => {
    switch (currentReportId) {
      case "project-bills":
        return [
          { header: "Project Name", key: "project_name" },
          { header: "Client", key: "client_name" },
          { header: "Approved PO Amount", key: "approved_po_amount", format: "currency" },
          { header: "Actual Billed", key: "actual_billed_amount", format: "currency" },
          { header: "Paid", key: "paid_amount", format: "currency" },
          { header: "Outstanding", key: "outstanding_amount", format: "currency" },
          { header: "Unbilled PO Balance", key: "unbilled_po_balance", format: "currency" },
          { header: "Billed w/o PO", key: "billed_without_po", format: "currency" },
          { header: "Bills", key: "bill_count", format: "number" },
        ];
      case "budget-vs-actual":
        return [
          { header: "Project Name", key: "project_name" },
          { header: "Client", key: "client_name" },
          { header: "Allocated Budget", key: "allocated_budget", format: "currency" },
          { header: "Committed PO Spend", key: "actual_po_spend", format: "currency" },
          { header: "Delivered POs", key: "delivered_spend", format: "currency" },
          { header: "Actual Billed (Zoho)", key: "actual_billed_amount", format: "currency" },
          { header: "Variance", key: "variance_amount", format: "currency" },
          { header: "Utilization %", key: "budget_utilization_pct", format: "percentage" },
          { header: "Status", key: "project_status" },
        ];
      case "po-register":
        return [
          { header: "PO Number", key: "po_number" },
          { header: "PO Date", key: "po_date", format: "date" },
          { header: "Project", key: "project_name" },
          { header: "Vendor", key: "vendor_name" },
          { header: "Items", key: "total_items", format: "number" },
          { header: "Subtotal", key: "subtotal", format: "currency" },
          { header: "Tax (GST)", key: "tax", format: "currency" },
          { header: "Total Amount", key: "total", format: "currency" },
          { header: "Status", key: "status", format: "status" },
        ];
      case "vendor-spend":
        return [
          { header: "Vendor Name", key: "vendor_name" },
          { header: "City", key: "city" },
          { header: "Category", key: "vendor_category" },
          { header: "Orders Count", key: "total_orders", format: "number" },
          { header: "Total Committed", key: "total_spent", format: "currency" },
          { header: "Avg Order Value", key: "avg_order_value", format: "currency" },
          { header: "Last Order Date", key: "last_order_date", format: "date" },
        ];
      case "rate-savings":
        return [
          { header: "PO Number", key: "po_number" },
          { header: "Project", key: "project_name" },
          { header: "Vendor", key: "vendor_name" },
          { header: "Item Name", key: "item_name" },
          { header: "Original Rate", key: "original_rate", format: "currency" },
          { header: "Reduced Rate", key: "reduced_rate", format: "currency" },
          { header: "Saved Amount", key: "reduction_amount", format: "currency" },
          { header: "Status", key: "status", format: "status" },
          { header: "Approved By", key: "approved_by_name" },
        ];
      case "projects-portfolio":
        return [
          { header: "Project Name", key: "name" },
          { header: "Client", key: "client" },
          { header: "Location", key: "location" },
          { header: "Allocated Budget", key: "allocated_budget", format: "currency" },
          { header: "Contract Revenue", key: "contract_revenue", format: "currency" },
          { header: "Committed PO Spend", key: "actual_spend", format: "currency" },
          { header: "Profit Margin %", key: "profit_margin_pct", format: "percentage" },
          { header: "Status", key: "status", format: "status" },
        ];
      case "materials-catalog":
        return [
          { header: "Material Name", key: "name" },
          { header: "Code", key: "code" },
          { header: "Category", key: "category" },
          { header: "Unit", key: "unit" },
          { header: "Benchmark Rate", key: "catalog_rate", format: "currency" },
          { header: "Total Qty Procured", key: "total_qty_bought", format: "number" },
          { header: "Total Committed", key: "total_amount_spent", format: "currency" },
          { header: "Orders", key: "order_count", format: "number" },
        ];
      case "po-requests-pipeline":
        return [
          { header: "Project Name", key: "project_name" },
          { header: "Requester", key: "requester_name" },
          { header: "Department", key: "department" },
          { header: "Items", key: "items_count", format: "number" },
          { header: "Total Qty", key: "total_qty", format: "number" },
          { header: "Status", key: "status", format: "status" },
          { header: "Created Date", key: "created_at", format: "date" },
        ];
      case "client-proposals":
        return [
          { header: "Project Name", key: "project_name" },
          { header: "Client / Vendor", key: "vendor_name" },
          { header: "Version", key: "version_number", format: "number" },
          { header: "Budget", key: "project_budget" },
          { header: "Status", key: "status", format: "status" },
          { header: "Created At", key: "created_at", format: "date" },
        ];
      case "site-progress":
        return [
          { header: "Project Name", key: "project_name" },
          { header: "Engineer", key: "engineer_name" },
          { header: "Report Date", key: "report_date", format: "date" },
          { header: "Summary", key: "summary" },
          { header: "Total Tasks", key: "total_tasks", format: "number" },
          { header: "Completed Tasks", key: "completed_tasks", format: "number" },
          { header: "Status", key: "status", format: "status" },
        ];
      case "audit-trail":
        return [
          { header: "Timestamp", key: "created_at", format: "date" },
          { header: "Username", key: "username" },
          { header: "Role", key: "role" },
          { header: "Module", key: "module" },
          { header: "Action", key: "action" },
          { header: "Details", key: "details" },
          { header: "IP Address", key: "ip_address" },
        ];
      case "executive-summary":
        return [
          { header: "Month", key: "month" },
          { header: "Committed POs", key: "po_count", format: "number" },
          { header: "Committed Value", key: "amount", format: "currency" },
        ];
      default:
        return [];
    }
  };

  // Fetch COMPLETE filtered dataset (all pages) for Excel / CSV / PDF / Print
  const fetchCompleteExportData = async () => {
    if (!currentReportId) return { columns: [], rows: [], summaryCards: [] as any[], subtitle: "" };
    const q = buildQueryParams({ exportAll: true });
    const endpoint = getEndpointForReport(currentReportId, q);
    const res = await apiFetch(endpoint);
    const full = res.ok ? await res.json() : reportData;

    const columns: ColumnDef[] =
      activeReport?.kind === "boq_local" ? getBoqReportColumns() : full?.columns || reportData?.columns || [];
    const rows: any[] =
      full?.records ||
      (Array.isArray(full) ? full : full?.monthlySpend || reportData?.records || []);
    const summaryCards = full?.summaryCards || reportData?.summaryCards || [];
    const dateLabel =
      full?.dateWindow?.label ||
      reportData?.dateWindow?.label ||
      (filters.financialYear !== "all" ? `FY ${filters.financialYear}` : filters.dateRange);
    const subtitle = `Period: ${dateLabel} • Total Records: ${rows.length}`;
    return { columns, rows, summaryCards, subtitle, dateLabel };
  };

  const runExport = async (mode: "excel" | "csv" | "pdf" | "print") => {
    if (!currentReportId || !activeReport) return;
    setExporting(true);
    try {
      const { columns, rows, summaryCards, subtitle, dateLabel } = await fetchCompleteExportData();
      const orgName = zohoMeta.organization?.name || "Concept Trunk Interiors";
      const fileSlug = `${activeReport.title.replace(/[^a-zA-Z0-9]+/g, "_")}_${dateLabel.replace(/[^a-zA-Z0-9-]+/g, "_")}`;

      if (mode === "excel") {
        exportToExcel(fileSlug, activeReport.title, columns, rows, {
          reportTitle: activeReport.title,
          dateRangeLabel: dateLabel,
          organizationName: orgName,
          summaryCards,
        });
      } else if (mode === "csv") {
        exportToCsv(fileSlug, columns, rows);
      } else if (mode === "pdf") {
        exportToPdf(fileSlug, activeReport.title, subtitle, columns, rows, true, orgName);
      } else {
        printReport(activeReport.title, subtitle, columns, rows, summaryCards, orgName);
      }
    } finally {
      setExporting(false);
    }
  };

  const renderReportContent = () => {
    if (!currentReportId || !activeReport) {
      return (
        <ReportsCatalog
          onSelectReport={handleSelectReport}
          orgInfo={{
            connected: zohoMeta.connected,
            name: zohoMeta.organization?.name,
            currencyCode: zohoMeta.organization?.currencyCode,
            fiscalYearStartMonth: zohoMeta.organization?.fiscalYearStartMonth,
            isGstRegistered: zohoMeta.organization?.isGstRegistered,
            gstIn: zohoMeta.organization?.gstIn,
          }}
        />
      );
    }

    // All Zoho Books / Zoho-derived / Unavailable reports
    if (activeReport.kind !== "boq_local") {
      return (
        <ZohoReportView
          data={reportData as ZohoReportPayload | null}
          loading={loadingData}
          sortBy={sortBy}
          sortDir={sortDir}
          onSortChange={handleSortChange}
          onPageChange={(p) => setPage(p)}
          onPageSizeChange={(ps) => {
            setPage(1);
            setPageSize(ps);
          }}
          onRetry={() => fetchReportData(true)}
          onNavigateToReport={handleSelectReport}
        />
      );
    }

    // Existing BOQ & Procurement Reports
    if (currentReportId === "executive-summary") {
      return (
        <ExecutiveSummaryReport
          data={reportData}
          loading={loadingData}
          onNavigateToReport={handleSelectReport}
        />
      );
    }
    if (currentReportId === "budget-vs-actual") {
      return (
        <BudgetVsActualReport
          records={reportData?.records || []}
          loading={loadingData}
          search={filters.search}
          onSearchChange={(search) => handleFilterChange({ search })}
        />
      );
    }
    if (currentReportId === "po-register") {
      return (
        <PurchaseOrdersReport
          records={reportData?.records || []}
          summary={reportData?.summary}
          loading={loadingData}
          search={filters.search}
          onSearchChange={(search) => handleFilterChange({ search })}
          selectedStatus={filters.status}
          onStatusChange={(status) => handleFilterChange({ status })}
          selectedVendorId={filters.vendorId}
          onVendorChange={(vendorId) => handleFilterChange({ vendorId })}
          vendors={boqVendors}
        />
      );
    }
    if (currentReportId === "vendor-spend") {
      return (
        <VendorSpendReport
          records={reportData?.records || []}
          loading={loadingData}
          search={filters.search}
          onSearchChange={(search) => handleFilterChange({ search })}
          onSelectDateRange={(dateRange) =>
            handleFilterChange({ dateRange, startDate: "", endDate: "", financialYear: "all" })
          }
          onSelectProject={(projectId) => handleFilterChange({ projectId })}
        />
      );
    }

    const records = reportData?.records || [];
    const columns = getBoqReportColumns();
    let summaryCards: SummaryCardItem[] = [];

    if (currentReportId === "project-bills" && reportData?.totals) {
      const t = reportData.totals;
      summaryCards = [
        { label: "Approved PO Amount", value: formatCurrency(t.approved_po_amount), subtext: "Committed (approved / ordered / delivered POs)" },
        { label: "Actual Billed", value: formatCurrency(t.actual_billed_amount), subtext: "Valid Zoho Books bills (excl. draft & void)" },
        { label: "Paid", value: formatCurrency(t.paid_amount), subtext: "Paid to vendors", color: "text-emerald-600" },
        { label: "Outstanding", value: formatCurrency(t.outstanding_amount), subtext: "Billed, still payable", color: "text-rose-600" },
        { label: "Unbilled PO Balance", value: formatCurrency(t.unbilled_po_balance), subtext: "PO commitment not yet billed", color: "text-amber-600" },
      ];
    } else if (currentReportId === "rate-savings") {
      summaryCards = [
        { label: "Total Negotiated Savings", value: formatCurrency(reportData?.totalSavings || 0), color: "text-emerald-600" },
        { label: "Negotiation Requests", value: records.length },
      ];
    } else if (currentReportId === "projects-portfolio") {
      const totalBudget = records.reduce((s: number, r: any) => s + parseFloat(r.allocated_budget || 0), 0);
      const totalSpend = records.reduce((s: number, r: any) => s + parseFloat(r.actual_spend || 0), 0);
      summaryCards = [
        { label: "Total Projects", value: records.length },
        { label: "Portfolio Budget", value: formatCompactCurrency(totalBudget), subtext: formatCurrency(totalBudget) },
        { label: "Committed PO Spend", value: formatCompactCurrency(totalSpend), color: "text-primary" },
      ];
    } else if (currentReportId === "materials-catalog") {
      const totalCatalogSpend = records.reduce((s: number, r: any) => s + parseFloat(r.total_amount_spent || 0), 0);
      summaryCards = [
        { label: "Listed Materials", value: reportData?.pagination?.total ?? records.length },
        { label: "Committed PO Spend", value: formatCompactCurrency(totalCatalogSpend), color: "text-primary" },
      ];
    }

    return (
      <GenericTableReport
        title={activeReport.title}
        description={activeReport.description}
        columns={columns}
        records={records}
        loading={loadingData}
        summaryCards={summaryCards}
        searchPlaceholder={`Search ${activeReport.title}...`}
        error={reportData?.error}
      />
    );
  };

  if (user && !isAdminOrSoftware) {
    return (
      <Layout>
        <div className="flex flex-col items-center justify-center min-h-[60vh] text-center p-6">
          <div className="w-14 h-14 rounded-full bg-rose-500/10 text-rose-500 flex items-center justify-center mb-4">
            <ShieldAlert className="h-7 w-7" />
          </div>
          <h2 className="text-xl font-bold text-foreground">Access Restricted</h2>
          <p className="text-sm text-muted-foreground mt-1 max-w-md">
            The Reports and Analytics module is restricted to Admin and Software Team members only.
          </p>
          <Button className="mt-4" onClick={() => setLocation("/dashboard")}>
            Back to Dashboard
          </Button>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-[1600px] mx-auto pb-12">
        <ReportsHeader
          currentReportId={currentReportId}
          activeReport={activeReport}
          onBackToCatalog={handleBackToCatalog}
          filters={filters}
          onFilterChange={handleFilterChange}
          onResetFilters={handleResetFilters}
          projects={projects}
          customers={zohoMeta.customers}
          vendors={zohoMeta.vendors}
          boqVendors={boqVendors}
          items={zohoMeta.items}
          branches={zohoMeta.branches}
          financialYears={financialYears}
          dateWindowLabel={reportData?.dateWindow?.label}
          fetchedAt={reportData?.fetchedAt}
          cached={reportData?.cached}
          orgName={zohoMeta.organization?.name}
          onRefresh={() => (currentReportId ? fetchReportData(true) : loadMetadata(true))}
          onExportExcel={() => runExport("excel")}
          onExportCsv={() => runExport("csv")}
          onExportPdf={() => runExport("pdf")}
          onPrint={() => runExport("print")}
          loading={loadingData}
          exporting={exporting}
        />

        {renderReportContent()}
      </div>
    </Layout>
  );
}
