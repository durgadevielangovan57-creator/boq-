import React, { useMemo, useState } from "react";
import {
  ArrowLeft,
  Building2,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileDown,
  FileSpreadsheet,
  FileText,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import type { FilterKey, ReportItem } from "./ReportsCatalog";

export interface FilterState {
  dateRange: string;
  startDate: string;
  endDate: string;
  financialYear: string;
  projectId: string;
  customerId: string;
  vendorId: string;
  itemId: string;
  status: string;
  gstType: string;
  branchId: string;
  search: string;
}

export interface OptionItem {
  id: string;
  name: string;
  sub?: string;
}

interface ReportsHeaderProps {
  currentReportId: string | null;
  activeReport?: ReportItem;
  onBackToCatalog: () => void;
  filters: FilterState;
  onFilterChange: (updates: Partial<FilterState>) => void;
  onResetFilters: () => void;
  projects: OptionItem[];
  customers: OptionItem[];
  vendors: OptionItem[];
  boqVendors: OptionItem[];
  items: OptionItem[];
  branches: OptionItem[];
  financialYears: { id: string; label: string }[];
  dateWindowLabel?: string;
  fetchedAt?: string;
  cached?: boolean;
  orgName?: string;
  onRefresh: () => void;
  onExportExcel: () => void;
  onExportCsv: () => void;
  onExportPdf: () => void;
  onPrint: () => void;
  loading?: boolean;
  exporting?: boolean;
}

const DATE_PRESETS = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "this_week", label: "This Week" },
  { id: "this_month", label: "This Month" },
  { id: "last_month", label: "Last Month" },
  { id: "this_quarter", label: "This Quarter (India FY)" },
  { id: "this_fy", label: "This Financial Year (Apr–Mar)" },
  { id: "prev_fy", label: "Previous Financial Year" },
  { id: "last3months", label: "Last 3 Months" },
  { id: "last6months", label: "Last 6 Months" },
  { id: "all", label: "All Time" },
  { id: "custom", label: "Custom Date Range..." },
];

function SearchableOptionPicker({
  label,
  allLabel,
  value,
  options,
  onChange,
  widthClass = "w-[210px]",
}: {
  label: string;
  allLabel: string;
  value: string;
  options: OptionItem[];
  onChange: (val: string) => void;
  widthClass?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return options.slice(0, 120);
    return options
      .filter(
        (o) =>
          o.name.toLowerCase().includes(term) ||
          (o.sub && o.sub.toLowerCase().includes(term))
      )
      .slice(0, 120);
  }, [options, q]);

  const selected = options.find((o) => o.id === value);

  return (
    <div className={widthClass}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className="h-8 w-full justify-between text-xs px-2.5 font-normal bg-background hover:bg-muted/50 cursor-pointer"
          >
            <span className="truncate">
              {value === "all" ? allLabel : selected?.name || label}
            </span>
            <ChevronDown className="h-3 w-3 opacity-50 shrink-0 ml-1" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[270px] p-2" align="start">
          <div className="space-y-2">
            <div className="relative">
              <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
              <Input
                placeholder={`Search ${label.toLowerCase()}...`}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="h-8 pl-8 text-xs"
                autoFocus
              />
            </div>
            <div className="max-h-56 overflow-y-auto space-y-0.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  onChange("all");
                  setOpen(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md hover:bg-muted text-left cursor-pointer ${
                  value === "all" ? "bg-primary/10 text-primary font-semibold" : "text-foreground"
                }`}
              >
                <span>{allLabel}</span>
                {value === "all" && <Check className="h-3.5 w-3.5 text-primary" />}
              </button>
              {filtered.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => {
                    onChange(o.id);
                    setOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md hover:bg-muted text-left cursor-pointer ${
                    value === o.id ? "bg-primary/10 text-primary font-semibold" : "text-foreground"
                  }`}
                >
                  <div className="truncate pr-2">
                    <div className="truncate">{o.name}</div>
                    {o.sub && <div className="text-[10px] text-muted-foreground truncate">{o.sub}</div>}
                  </div>
                  {value === o.id && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                </button>
              ))}
              {filtered.length === 0 && (
                <div className="p-3 text-center text-xs text-muted-foreground">
                  No match for "{q}"
                </div>
              )}
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function ReportsHeader({
  currentReportId,
  activeReport,
  onBackToCatalog,
  filters,
  onFilterChange,
  onResetFilters,
  projects,
  customers,
  vendors,
  boqVendors,
  items,
  branches,
  financialYears,
  dateWindowLabel,
  fetchedAt,
  cached,
  orgName,
  onRefresh,
  onExportExcel,
  onExportCsv,
  onExportPdf,
  onPrint,
  loading = false,
  exporting = false,
}: ReportsHeaderProps) {
  const supported = useMemo(
    () => new Set<FilterKey>(activeReport?.supportedFilters || []),
    [activeReport]
  );

  const isBoqReport = activeReport?.kind === "boq_local";
  const activeVendorList = isBoqReport ? boqVendors : vendors;

  const hasCustomFilters =
    filters.projectId !== "all" ||
    filters.customerId !== "all" ||
    filters.vendorId !== "all" ||
    filters.itemId !== "all" ||
    filters.status !== "all" ||
    filters.gstType !== "all" ||
    filters.branchId !== "all" ||
    filters.financialYear !== "all" ||
    Boolean(filters.search);

  const presetLabel =
    DATE_PRESETS.find((p) => p.id === filters.dateRange)?.label || filters.dateRange;

  // Landing Catalog Header (clean, no irrelevant filters)
  if (!currentReportId || !activeReport) {
    return (
      <div className="bg-card border border-border rounded-lg px-5 py-4 mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-primary">Reports Center</span>
            {orgName && (
              <>
                <span>•</span>
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
                  {orgName}
                </span>
              </>
            )}
          </div>
          <h1 className="text-xl md:text-2xl font-bold tracking-tight text-foreground mt-0.5">
            Reports
          </h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Accounting, GST (India), Receivables, Payables, Inventory, and BOQ Procurement reports.
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={onRefresh}
          disabled={loading}
          className="h-8 gap-1.5 text-xs font-medium self-start sm:self-auto cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-primary" : ""}`} />
          <span>Sync Metadata</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-lg p-4 md:p-5 mb-5 space-y-4">
      {/* Top Bar: Breadcrumb, Title, Back, Export & Print */}
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={onBackToCatalog}
              className="hover:text-primary transition-colors inline-flex items-center gap-1 font-medium text-primary cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Reports
            </button>
            <ChevronRight className="h-3.5 w-3.5" />
            <span>{activeReport.category}</span>
            <ChevronRight className="h-3.5 w-3.5" />
            <span className="text-foreground font-semibold">{activeReport.title}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-foreground">
              {activeReport.title}
            </h1>
            {dateWindowLabel && (
              <Badge variant="secondary" className="text-[11px] font-medium">
                {dateWindowLabel}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>{activeReport.description}</span>
            {fetchedAt && (
              <span className="text-[11px] text-muted-foreground/80">
                • Updated {new Date(fetchedAt).toLocaleTimeString("en-IN")}
                {cached ? " (cached)" : ""}
              </span>
            )}
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={loading}
            className="h-8 gap-1.5 text-xs font-medium cursor-pointer"
            title="Fetch latest data (bypass cache)"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-primary" : ""}`} />
            <span>Refresh</span>
          </Button>

          {activeReport.kind !== "unavailable" && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={onPrint}
                disabled={loading || exporting}
                className="h-8 gap-1.5 text-xs font-medium cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Print</span>
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={loading || exporting}
                    className="h-8 gap-1.5 text-xs font-semibold cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{exporting ? "Exporting..." : "Export"}</span>
                    <ChevronDown className="h-3 w-3 opacity-80" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">
                    Export Complete Filtered Report
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={onExportExcel} className="gap-2.5 text-xs cursor-pointer">
                    <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
                    <div>
                      <div className="font-medium">Excel (.xlsx)</div>
                      <div className="text-[10px] text-muted-foreground">Formatted spreadsheet</div>
                    </div>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onExportPdf} className="gap-2.5 text-xs cursor-pointer">
                    <FileText className="h-4 w-4 text-rose-600" />
                    <div>
                      <div className="font-medium">PDF Document (.pdf)</div>
                      <div className="text-[10px] text-muted-foreground">Printable report table</div>
                    </div>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onExportCsv} className="gap-2.5 text-xs cursor-pointer">
                    <FileDown className="h-4 w-4 text-blue-600" />
                    <div>
                      <div className="font-medium">CSV (.csv)</div>
                      <div className="text-[10px] text-muted-foreground">Raw tabular export</div>
                    </div>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
        </div>
      </div>

      {/* Contextual Filters Toolbar (only shows relevant filters for this report) */}
      {supported.size > 0 && (
        <div className="pt-3 border-t border-border space-y-2.5">
          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <div className="flex items-center gap-1.5 text-muted-foreground font-semibold shrink-0">
              <SlidersHorizontal className="h-3.5 w-3.5 text-primary" />
              <span>Filters:</span>
            </div>

            {supported.has("dateRange") && (
              <div className="w-[220px]">
                <Select
                  value={filters.dateRange}
                  onValueChange={(val) =>
                    onFilterChange(
                      val === "custom"
                        ? { dateRange: "custom", financialYear: "all" }
                        : { dateRange: val, startDate: "", endDate: "", financialYear: "all" }
                    )
                  }
                >
                  <SelectTrigger className="h-8 text-xs bg-background">
                    <Calendar className="h-3.5 w-3.5 text-primary mr-1.5 shrink-0" />
                    <SelectValue placeholder="Select Period" />
                  </SelectTrigger>
                  <SelectContent className="max-h-80">
                    <SelectGroup>
                      <SelectLabel className="text-[10px] uppercase text-muted-foreground">
                        Date Presets
                      </SelectLabel>
                      {DATE_PRESETS.filter((p) => p.id !== "custom").map((p) => (
                        <SelectItem key={p.id} value={p.id} className="text-xs">
                          {p.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                    <SelectSeparator />
                    <SelectItem value="custom" className="text-xs font-medium text-primary">
                      Custom Date Range...
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {supported.has("financialYear") && financialYears.length > 0 && (
              <div className="w-[185px]">
                <Select
                  value={filters.financialYear}
                  onValueChange={(val) =>
                    onFilterChange({
                      financialYear: val,
                      ...(val !== "all" ? { startDate: "", endDate: "" } : {}),
                    })
                  }
                >
                  <SelectTrigger className="h-8 text-xs bg-background">
                    <SelectValue placeholder="Financial Year" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all" className="text-xs">
                      FY: Use Date Preset
                    </SelectItem>
                    {financialYears.map((fy) => (
                      <SelectItem key={fy.id} value={fy.id} className="text-xs">
                        {fy.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {supported.has("customer") && (
              <SearchableOptionPicker
                label="Customer"
                allLabel={`All Customers (${customers.length})`}
                value={filters.customerId}
                options={customers}
                onChange={(customerId) => onFilterChange({ customerId })}
              />
            )}

            {supported.has("vendor") && (
              <SearchableOptionPicker
                label="Vendor"
                allLabel={`All Vendors (${activeVendorList.length})`}
                value={filters.vendorId}
                options={activeVendorList}
                onChange={(vendorId) => onFilterChange({ vendorId })}
              />
            )}

            {supported.has("project") && (
              <SearchableOptionPicker
                label="Project"
                allLabel={`All Projects (${projects.length})`}
                value={filters.projectId}
                options={projects}
                onChange={(projectId) => onFilterChange({ projectId })}
              />
            )}

            {supported.has("item") && (
              <SearchableOptionPicker
                label="Item"
                allLabel={`All Items (${items.length})`}
                value={filters.itemId}
                options={items}
                onChange={(itemId) => onFilterChange({ itemId })}
              />
            )}

            {supported.has("status") && activeReport.statusOptions && (
              <div className="w-[155px]">
                <Select
                  value={filters.status}
                  onValueChange={(status) => onFilterChange({ status })}
                >
                  <SelectTrigger className="h-8 text-xs bg-background">
                    <SelectValue placeholder="All Statuses" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all" className="text-xs">
                      All Statuses
                    </SelectItem>
                    {activeReport.statusOptions.map((st) => (
                      <SelectItem key={st.id} value={st.id} className="text-xs">
                        {st.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {supported.has("gstType") && (
              <div className="w-[135px]">
                <Select
                  value={filters.gstType}
                  onValueChange={(gstType) => onFilterChange({ gstType })}
                >
                  <SelectTrigger className="h-8 text-xs bg-background">
                    <SelectValue placeholder="GST Type" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all" className="text-xs">All GST Types</SelectItem>
                    <SelectItem value="CGST" className="text-xs">CGST</SelectItem>
                    <SelectItem value="SGST" className="text-xs">SGST</SelectItem>
                    <SelectItem value="IGST" className="text-xs">IGST</SelectItem>
                    <SelectItem value="CESS" className="text-xs">CESS</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {supported.has("branch") && branches.length > 0 && (
              <div className="w-[155px]">
                <Select
                  value={filters.branchId}
                  onValueChange={(branchId) => onFilterChange({ branchId })}
                >
                  <SelectTrigger className="h-8 text-xs bg-background">
                    <SelectValue placeholder="All Branches" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all" className="text-xs">
                      All Branches ({branches.length})
                    </SelectItem>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id} className="text-xs">
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {supported.has("search") && (
              <div className="relative min-w-[180px] max-w-[250px] flex-1">
                <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                <Input
                  placeholder="Search within report..."
                  value={filters.search}
                  onChange={(e) => onFilterChange({ search: e.target.value })}
                  className="h-8 pl-8 text-xs bg-background"
                />
                {filters.search && (
                  <button
                    type="button"
                    onClick={() => onFilterChange({ search: "" })}
                    className="absolute right-2 top-2 text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}

            {hasCustomFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onResetFilters}
                className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground gap-1 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Reset</span>
              </Button>
            )}
          </div>

          {/* Custom Date Inputs */}
          {supported.has("dateRange") && filters.dateRange === "custom" && (
            <div className="flex flex-wrap items-center gap-3 bg-muted/40 px-3 py-2 rounded-md border border-border text-xs">
              <span className="font-semibold text-foreground">Custom Range:</span>
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">From:</span>
                <Input
                  type="date"
                  value={filters.startDate}
                  onChange={(e) => onFilterChange({ startDate: e.target.value })}
                  className="h-8 w-36 text-xs bg-background"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">To:</span>
                <Input
                  type="date"
                  value={filters.endDate}
                  onChange={(e) => onFilterChange({ endDate: e.target.value })}
                  className="h-8 w-36 text-xs bg-background"
                />
              </div>
              <span className="text-[11px] text-muted-foreground">
                Active: {presetLabel}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
