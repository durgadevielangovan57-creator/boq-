import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ChevronsUpDown,
  Info,
  Loader2,
  Package,
  Search,
  Send,
  ShieldCheck,
  Store,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useData } from "@/lib/store";
import { cn } from "@/lib/utils";
import apiFetch from "@/lib/api";

interface DropdownOption {
  value: string;
  label: string;
  sublabel?: string;
}

/**
 * Dialog-safe searchable dropdown: aligns directly with its trigger, stays
 * bounded within viewport collisions, supports mouse-wheel & scrollbar scroll
 * inside a Radix Dialog (`modal={true}` + `onWheel` stopPropagation), and
 * includes an inline search bar.
 */
function SearchableDropdown({
  value,
  onValueChange,
  options,
  placeholder,
  searchPlaceholder,
  emptyText,
  disabled,
  triggerClassName,
}: {
  value: string;
  onValueChange: (val: string) => void;
  options: DropdownOption[];
  placeholder: string;
  searchPlaceholder: string;
  emptyText: string;
  disabled?: boolean;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = useMemo(() => options.find((o) => o.value === value), [options, value]);

  return (
    <Popover open={open} onOpenChange={setOpen} modal={true}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          className={cn(
            "h-8 w-full justify-between px-2.5 text-xs font-normal bg-background",
            !selected && "text-muted-foreground",
            triggerClassName,
          )}
        >
          <span className="truncate text-left">
            {selected ? `${selected.label}${selected.sublabel ? ` (${selected.sublabel})` : ""}` : placeholder}
          </span>
          <ChevronsUpDown className="ml-1.5 h-3.5 w-3.5 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      {open && (
        <PopoverContent
          align="start"
          side="bottom"
          sideOffset={4}
          collisionPadding={12}
          className="z-[60] w-[var(--radix-popover-trigger-width)] min-w-[260px] max-w-[340px] p-0"
        >
          <Command>
            <CommandInput placeholder={searchPlaceholder} className="h-9 text-xs" />
            <CommandList
              className="max-h-56 overflow-y-auto overscroll-contain"
              onWheel={(e) => e.stopPropagation()}
            >
              <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">
                {emptyText}
              </CommandEmpty>
              <CommandGroup>
                {options.map((opt) => (
                  <CommandItem
                    key={opt.value}
                    value={`${opt.label} ${opt.sublabel || ""} ${opt.value}`}
                    onSelect={() => {
                      onValueChange(opt.value);
                      setOpen(false);
                    }}
                    className="text-xs cursor-pointer"
                  >
                    <Check
                      className={cn(
                        "mr-2 h-3.5 w-3.5 shrink-0",
                        value === opt.value ? "opacity-100 text-emerald-600" : "opacity-0",
                      )}
                    />
                    <span className="truncate">{opt.label}</span>
                    {opt.sublabel && (
                      <span className="ml-1 text-[11px] text-muted-foreground shrink-0">
                        ({opt.sublabel})
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      )}
    </Popover>
  );
}

interface ShopOption {
  id: string;
  name: string;
  city?: string | null;
}

interface CandidateRow {
  rowKey: string;
  quoteId: string;
  quoteNumber: string;
  quoteTitle: string;
  quoteKind: string;
  quoteStatus: string;
  quoteItemId: string;
  vendorId: string | null;
  vendorName: string;
  matchedShopId: string | null;
  matchedShopName: string | null;
  itemName: string;
  unit: string;
  quantity: number | null;
  quotedRate: number;
  originalQuoteRate: number | null;
  vendorRateEntered: boolean;
  remarks: string | null;
  matchType: "existing_shop_material" | "existing_material_new_shop" | "new_material";
  source: "quote_rate_update" | "quote_shop_material" | "quote_new_material";
  existingMaterialId: string | null;
  baseMaterialId: string | null;
  templateId: string | null;
  previousRate: number | null;
  isSameRate: boolean;
  pendingDuplicate: {
    id: string;
    rate: number;
    requestedBy: string | null;
    submittedAt: string;
  } | null;
  quoteSelectionLock?: {
    id: string;
    status: "approved" | "pending";
    rate: number | null;
    vendorName: string;
    shopName: string | null;
    requestedBy: string | null;
    approvedBy: string | null;
    submittedAt: string;
    approvedAt: string | null;
  } | null;
  metadata: {
    category: string;
    subcategory: string;
    brandname: string;
    modelnumber: string;
    product: string;
    technicalspecification: string;
    hsn_code: string;
    sac_code: string;
  };
}

interface RowDraft {
  shopId: string;
  requestedRate: string;
  unit: string;
  category: string;
  subcategory: string;
  brandname: string;
  modelnumber: string;
  hsn_code: string;
  sac_code: string;
  technicalspecification: string;
}

const MATCH_BADGE: Record<
  CandidateRow["matchType"],
  { label: string; className: string; hint: string }
> = {
  existing_shop_material: {
    label: "Existing Material (Rate Update)",
    className: "border-amber-300 bg-amber-50 text-amber-800",
    hint: "Updates existing material rate in this shop after Admin approval",
  },
  existing_material_new_shop: {
    label: "Existing Material (New Shop)",
    className: "border-indigo-300 bg-indigo-50 text-indigo-800",
    hint: "Adds shop-specific rate for this catalog material after Admin approval",
  },
  new_material: {
    label: "New Material",
    className: "border-emerald-300 bg-emerald-50 text-emerald-800",
    hint: "Creates new material in Materials Master after Admin approval",
  },
};

const money = (n: number | null | undefined) => {
  if (n == null || !Number.isFinite(Number(n))) return "—";
  return `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export function QuoteMaterialSubmitDialog({
  open,
  onOpenChange,
  quoteIds,
  onSubmitted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  quoteIds: string[];
  onSubmitted?: () => void;
}) {
  const { toast } = useToast();
  const { refreshPendingApprovals } = useData();
  const queryClient = useQueryClient();

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [candidates, setCandidates] = useState<CandidateRow[]>([]);
  const [shops, setShops] = useState<ShopOption[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [quotesMeta, setQuotesMeta] = useState<any[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [checkingShopForKey, setCheckingShopForKey] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | "eligible" | CandidateRow["matchType"]>("all");
  const [lastResult, setLastResult] = useState<{ created: number; skipped: { itemName: string; vendorName: string; reason: string }[] } | null>(null);

  const stableIdsKey = quoteIds.join(",");

  const loadPreview = useCallback(async () => {
    if (!open || quoteIds.length === 0) return;
    setLoading(true);
    setLastResult(null);
    try {
      const res = await apiFetch(`/api/quote-material-approvals/preview?quoteIds=${encodeURIComponent(quoteIds.join(","))}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed to load quoted materials");
      }
      const data = await res.json();
      const rows: CandidateRow[] = Array.isArray(data.candidates) ? data.candidates : [];
      setCandidates(rows);
      setShops(Array.isArray(data.shops) ? data.shops : []);
      setCategories(Array.isArray(data.categories) ? data.categories : []);
      setQuotesMeta(Array.isArray(data.quotes) ? data.quotes : []);

      const nextDrafts: Record<string, RowDraft> = {};
      const autoSelect = new Set<string>();
      const materialCount = new Map<string, number>();
      for (const r of rows) {
        const mk = r.existingMaterialId || r.baseMaterialId || r.templateId || r.itemName.trim().toLowerCase();
        materialCount.set(mk, (materialCount.get(mk) || 0) + 1);
      }
      for (const r of rows) {
        nextDrafts[r.rowKey] = {
          shopId: r.matchedShopId || "",
          requestedRate: String(r.quotedRate ?? ""),
          unit: r.unit || "pcs",
          category: r.metadata?.category || "",
          subcategory: r.metadata?.subcategory || "",
          brandname: r.metadata?.brandname || "",
          modelnumber: r.metadata?.modelnumber || "",
          hsn_code: r.metadata?.hsn_code || "",
          sac_code: r.metadata?.sac_code || "",
          technicalspecification: r.metadata?.technicalspecification || "",
        };
        const mk = r.existingMaterialId || r.baseMaterialId || r.templateId || r.itemName.trim().toLowerCase();
        const isUniqueMaterialOption = (materialCount.get(mk) || 0) === 1;
        if (isUniqueMaterialOption && r.matchedShopId && !r.quoteSelectionLock && !r.pendingDuplicate && !r.isSameRate) {
          autoSelect.add(r.rowKey);
        }
      }
      setDrafts(nextDrafts);
      setSelectedKeys(autoSelect);
    } catch (err: any) {
      toast({
        title: "Could not load quote materials",
        description: err?.message || "Please try again.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [open, stableIdsKey, toast]);

  useEffect(() => {
    if (open) {
      setSearch("");
      setTypeFilter("all");
      setExpandedKey(null);
      loadPreview();
    }
  }, [open, loadPreview]);

  const materialKeyOf = (r: CandidateRow) =>
    r.existingMaterialId || r.baseMaterialId || r.templateId || r.itemName.trim().toLowerCase();

  const materialStats = useMemo(() => {
    const countsByKey = new Map<string, number>();
    const minRateByKey = new Map<string, number>();
    for (const c of candidates) {
      const k = materialKeyOf(c);
      countsByKey.set(k, (countsByKey.get(k) || 0) + 1);
      const prev = minRateByKey.get(k);
      if (prev === undefined || c.quotedRate < prev) minRateByKey.set(k, c.quotedRate);
    }
    return { countsByKey, minRateByKey };
  }, [candidates]);

  const rowEligibility = (r: CandidateRow): { ok: boolean; reason?: string } => {
    if (r.quoteSelectionLock) {
      const st = r.quoteSelectionLock.status === "approved" ? "Approved" : "Pending approval";
      return {
        ok: false,
        reason: `Locked (${st}: ${r.quoteSelectionLock.vendorName}${r.quoteSelectionLock.rate != null ? ` at ₹${r.quoteSelectionLock.rate.toFixed(2)}` : ""})`,
      };
    }
    const myKey = materialKeyOf(r);
    const conflictSelected = Array.from(selectedKeys).find((k) => {
      if (k === r.rowKey) return false;
      const other = candidates.find((c) => c.rowKey === k);
      return other && materialKeyOf(other) === myKey;
    });
    if (conflictSelected) {
      return { ok: false, reason: "One rate already selected for this material" };
    }
    const d = drafts[r.rowKey];
    const shopId = d?.shopId || r.matchedShopId || "";
    const rate = Number(d?.requestedRate ?? r.quotedRate);
    if (!shopId) return { ok: false, reason: "Select a target BOQ shop" };
    if (!Number.isFinite(rate) || rate <= 0) return { ok: false, reason: "Valid rate (> 0) required" };
    if (r.pendingDuplicate) return { ok: false, reason: `Already pending approval (₹${r.pendingDuplicate.rate.toFixed(2)})` };
    if (r.previousRate !== null && Math.abs(r.previousRate - rate) < 0.005) {
      return { ok: false, reason: "Rate matches current shop rate" };
    }
    return { ok: true };
  };

  const updateDraft = (rowKey: string, patch: Partial<RowDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [rowKey]: { ...(prev[rowKey] || ({} as RowDraft)), ...patch },
    }));
  };

  const handleShopChange = async (row: CandidateRow, newShopId: string) => {
    updateDraft(row.rowKey, { shopId: newShopId });
    if (!newShopId) return;

    // Also find other unmatched rows from the same vendorName in this dialog and offer auto-apply seamlessly if same vendor
    const matchingRows = candidates.filter(
      (c) =>
        c.rowKey === row.rowKey ||
        (!drafts[c.rowKey]?.shopId &&
          c.vendorName.trim().toLowerCase() === row.vendorName.trim().toLowerCase()),
    );

    const payloadItems = matchingRows.map((m) => ({
      rowKey: m.rowKey,
      materialId: m.existingMaterialId || m.baseMaterialId || null,
      itemName: m.itemName,
      brandname: drafts[m.rowKey]?.brandname || m.metadata?.brandname || null,
      quotedRate: Number(drafts[m.rowKey]?.requestedRate ?? m.quotedRate),
    }));

    setCheckingShopForKey(row.rowKey);
    try {
      const res = await apiFetch("/api/quote-material-approvals/check-match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shopId: newShopId, items: payloadItems }),
      });
      if (!res.ok) return;
      const data = await res.json();
      const map = data.results || {};
      const selectedShopObj = shops.find((s) => s.id === newShopId);

      setDrafts((prev) => {
        const next = { ...prev };
        for (const m of matchingRows) {
          next[m.rowKey] = { ...(next[m.rowKey] || ({} as RowDraft)), shopId: newShopId };
        }
        return next;
      });

      setCandidates((prev) =>
        prev.map((c) => {
          const updated = map[c.rowKey];
          if (!updated) return c;
          return {
            ...c,
            matchedShopId: newShopId,
            matchedShopName: selectedShopObj?.name || c.matchedShopName,
            matchType: updated.matchType,
            source: updated.source,
            existingMaterialId: updated.existingMaterialId,
            baseMaterialId: updated.baseMaterialId,
            templateId: updated.templateId,
            previousRate: updated.previousRate,
            isSameRate: updated.isSameRate,
            pendingDuplicate: updated.pendingDuplicate,
          };
        }),
      );
    } finally {
      setCheckingShopForKey(null);
    }
  };

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return candidates.filter((c) => {
      if (typeFilter === "eligible" && !rowEligibility(c).ok) return false;
      if (
        typeFilter !== "all" &&
        typeFilter !== "eligible" &&
        c.matchType !== typeFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        c.itemName.toLowerCase().includes(q) ||
        c.vendorName.toLowerCase().includes(q) ||
        c.quoteNumber.toLowerCase().includes(q) ||
        (c.matchedShopName || "").toLowerCase().includes(q)
      );
    });
  }, [candidates, drafts, search, typeFilter]);

  const eligibleVisibleKeys = useMemo(
    () => filteredCandidates.filter((c) => rowEligibility(c).ok).map((c) => c.rowKey),
    [filteredCandidates, drafts],
  );

  const selectedEligibleKeys = useMemo(
    () => Array.from(selectedKeys).filter((k) => {
      const row = candidates.find((c) => c.rowKey === k);
      return row ? rowEligibility(row).ok : false;
    }),
    [selectedKeys, candidates, drafts],
  );

  const toggleRow = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
        return next;
      }
      const target = candidates.find((c) => c.rowKey === key);
      if (target) {
        const myKey = materialKeyOf(target);
        // Ensure at most one rate row can stay selected per material
        for (const existingKey of Array.from(next)) {
          const other = candidates.find((c) => c.rowKey === existingKey);
          if (other && materialKeyOf(other) === myKey) {
            next.delete(existingKey);
          }
        }
      }
      next.add(key);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    if (selectedEligibleKeys.length > 0) {
      setSelectedKeys(new Set());
      return;
    }
    // Pick at most one eligible row (lowest quoted rate) per distinct material
    const bestByMaterial = new Map<string, CandidateRow>();
    for (const c of filteredCandidates) {
      if (!rowEligibility(c).ok) continue;
      const mk = materialKeyOf(c);
      const prev = bestByMaterial.get(mk);
      if (!prev || c.quotedRate < prev.quotedRate) {
        bestByMaterial.set(mk, c);
      }
    }
    setSelectedKeys(new Set(Array.from(bestByMaterial.values()).map((c) => c.rowKey)));
  };

  const handleSubmit = async () => {
    if (selectedEligibleKeys.length === 0) return;
    setSubmitting(true);
    try {
      const payloadItems = selectedEligibleKeys
        .map((key) => {
          const row = candidates.find((c) => c.rowKey === key);
          const d = drafts[key];
          if (!row || !d) return null;
          return {
            quoteId: row.quoteId,
            quoteItemId: row.quoteItemId,
            vendorId: row.vendorId,
            vendorName: row.vendorName,
            shopId: d.shopId,
            itemName: row.itemName,
            requestedRate: Number(d.requestedRate),
            unit: d.unit || row.unit,
            category: d.category,
            subcategory: d.subcategory,
            brandname: d.brandname,
            modelnumber: d.modelnumber,
            hsn_code: d.hsn_code,
            sac_code: d.sac_code,
            technicalspecification: d.technicalspecification,
            existingMaterialId: row.existingMaterialId,
            baseMaterialId: row.baseMaterialId,
            remarks: row.remarks,
          };
        })
        .filter(Boolean);

      const res = await apiFetch("/api/quote-material-approvals/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: payloadItems }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || "Submission failed");
      }

      setLastResult({
        created: Number(data.created || 0),
        skipped: Array.isArray(data.skipped) ? data.skipped : [],
      });

      toast({
        title: data.created > 0 ? "Submitted for Admin Approval" : "No Requests Created",
        description: data.message,
        variant: data.created > 0 ? undefined : "destructive",
      });

      queryClient.invalidateQueries({ queryKey: ["pending-material-submissions"] });
      refreshPendingApprovals();
      onSubmitted?.();
      await loadPreview();
    } catch (err: any) {
      toast({
        title: "Submission Failed",
        description: err?.message || "Could not submit selected items",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const counts = useMemo(() => {
    let rateUpdate = 0;
    let newShop = 0;
    let newMat = 0;
    let pending = 0;
    for (const c of candidates) {
      if (c.matchType === "existing_shop_material") rateUpdate++;
      else if (c.matchType === "existing_material_new_shop") newShop++;
      else newMat++;
      if (c.pendingDuplicate) pending++;
    }
    return { total: candidates.length, rateUpdate, newShop, newMat, pending };
  }, [candidates]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl max-h-[92vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-emerald-600" />
            Submit Quoted Material Rates for Admin Approval
          </DialogTitle>
          <DialogDescription>
            Review quoted rates from {quotesMeta.length || quoteIds.length} quote(s). Existing Materials Master rates remain
            untouched until approved in Materials Approval.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="py-16 flex flex-col items-center justify-center gap-2 text-muted-foreground">
            <Loader2 className="h-7 w-7 animate-spin" />
            <p className="text-sm">Matching quoted items with Materials Master &amp; checking duplicates…</p>
          </div>
        ) : candidates.length === 0 ? (
          <div className="py-12 text-center space-y-2">
            <Package className="h-10 w-10 mx-auto text-muted-foreground/60" />
            <p className="font-medium text-sm">No vendor-quoted rates found in the selected quote(s).</p>
            <p className="text-xs text-muted-foreground">
              Vendors must submit at least one rate before items can be sent to Materials Approval.
            </p>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col gap-3">
            {/* Summary strip */}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="outline" className="bg-slate-50">
                Total Quoted Entries: {counts.total}
              </Badge>
              <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800">
                Existing Rate Updates: {counts.rateUpdate}
              </Badge>
              <Badge variant="outline" className="border-indigo-300 bg-indigo-50 text-indigo-800">
                New Shop Mappings: {counts.newShop}
              </Badge>
              <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-800">
                New Materials: {counts.newMat}
              </Badge>
              {counts.pending > 0 && (
                <Badge variant="outline" className="border-orange-300 bg-orange-50 text-orange-800">
                  Already Pending: {counts.pending}
                </Badge>
              )}
            </div>

            {lastResult && (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">
                    {lastResult.created} request(s) queued in Materials Approval
                  </span>
                  {lastResult.skipped.length > 0 && (
                    <span className="text-emerald-800">
                      {" "}
                      ({lastResult.skipped.length} skipped:{" "}
                      {lastResult.skipped.map((s) => `${s.itemName}: ${s.reason}`).slice(0, 3).join("; ")}
                      {lastResult.skipped.length > 3 ? "…" : ""})
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Filters */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="h-4 w-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search material, vendor, quote #, or shop…"
                  className="pl-8 h-9"
                />
              </div>
              <Select value={typeFilter} onValueChange={(v: any) => setTypeFilter(v)}>
                <SelectTrigger className="w-[210px] h-9">
                  <SelectValue placeholder="Filter items" />
                </SelectTrigger>
                <SelectContent position="popper" className="max-h-60">
                  <SelectItem value="all">All items ({candidates.length})</SelectItem>
                  <SelectItem value="eligible">Ready to submit</SelectItem>
                  <SelectItem value="existing_shop_material">Existing Rate Updates ({counts.rateUpdate})</SelectItem>
                  <SelectItem value="existing_material_new_shop">New Shop Mapping ({counts.newShop})</SelectItem>
                  <SelectItem value="new_material">New Materials ({counts.newMat})</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Table */}
            <div className="flex-1 min-h-0 overflow-auto border rounded-md">
              <Table>
                <TableHeader className="bg-slate-50 sticky top-0 z-10">
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={selectedEligibleKeys.length > 0}
                        onCheckedChange={toggleSelectAllVisible}
                        aria-label="Select one lowest rate per eligible material"
                      />
                    </TableHead>
                    <TableHead>Quote &amp; Vendor</TableHead>
                    <TableHead>Material &amp; Type</TableHead>
                    <TableHead className="min-w-[230px]">Target Shop</TableHead>
                    <TableHead className="text-right">Prev Rate</TableHead>
                    <TableHead className="text-right w-[130px]">Quoted Rate</TableHead>
                    <TableHead className="min-w-[200px]">Category / Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredCandidates.map((row) => {
                    const d = drafts[row.rowKey] || {
                      shopId: row.matchedShopId || "",
                      requestedRate: String(row.quotedRate ?? ""),
                      unit: row.unit || "pcs",
                      category: row.metadata?.category || "",
                      subcategory: row.metadata?.subcategory || "",
                      brandname: row.metadata?.brandname || "",
                      modelnumber: row.metadata?.modelnumber || "",
                      hsn_code: row.metadata?.hsn_code || "",
                      sac_code: row.metadata?.sac_code || "",
                      technicalspecification: row.metadata?.technicalspecification || "",
                    };
                    const elig = rowEligibility(row);
                    const badgeCfg = MATCH_BADGE[row.matchType];
                    const isExpanded = expandedKey === row.rowKey;

                    return (
                      <Fragment key={row.rowKey}>
                        <TableRow
                          className={!elig.ok ? "bg-slate-50/70" : selectedKeys.has(row.rowKey) ? "bg-emerald-50/40" : ""}
                        >
                          <TableCell className="align-top pt-3">
                            <Checkbox
                              checked={elig.ok && selectedKeys.has(row.rowKey)}
                              disabled={!elig.ok}
                              onCheckedChange={() => toggleRow(row.rowKey)}
                              aria-label={`Select ${row.itemName}`}
                            />
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="font-medium text-xs text-slate-900">{row.quoteNumber}</div>
                            <div className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
                              <Store className="h-3 w-3 shrink-0" />
                              <span className="truncate max-w-[160px]" title={row.vendorName}>
                                {row.vendorName}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="font-medium text-sm text-slate-900">{row.itemName}</div>
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              <Badge variant="outline" className={`text-[10px] px-1.5 py-0 ${badgeCfg.className}`} title={badgeCfg.hint}>
                                {badgeCfg.label}
                              </Badge>
                              {(materialStats.countsByKey.get(materialKeyOf(row)) || 0) > 1 &&
                                materialStats.minRateByKey.get(materialKeyOf(row)) === row.quotedRate && (
                                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-blue-300 bg-blue-50 text-blue-700">
                                    Lowest Quote
                                  </Badge>
                                )}
                              <span className="text-xs text-muted-foreground">({d.unit || "pcs"})</span>
                            </div>
                            {!elig.ok && elig.reason && (
                              <div className="text-[11px] text-amber-700 flex items-center gap-1 mt-1">
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                                {elig.reason}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="flex items-center gap-1.5 w-[225px]">
                              <SearchableDropdown
                                value={d.shopId}
                                onValueChange={(v) => handleShopChange(row, v)}
                                options={shops.map((s) => ({
                                  value: s.id,
                                  label: s.name,
                                  sublabel: s.city || undefined,
                                }))}
                                placeholder="Select BOQ Shop…"
                                searchPlaceholder="Search shop or city…"
                                emptyText="No matching shop found."
                                disabled={checkingShopForKey === row.rowKey}
                                triggerClassName={!d.shopId ? "border-amber-400" : ""}
                              />
                              {checkingShopForKey === row.rowKey && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground shrink-0" />
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="align-top text-right text-xs text-muted-foreground pt-3">
                            {row.previousRate != null ? money(row.previousRate) : <span className="italic">New</span>}
                          </TableCell>
                          <TableCell className="align-top text-right">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={d.requestedRate}
                              onChange={(e) => updateDraft(row.rowKey, { requestedRate: e.target.value })}
                              className="h-8 text-xs text-right font-semibold"
                            />
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="flex flex-col items-start gap-1 w-[195px]">
                              {row.matchType === "new_material" ? (
                                categories.length > 0 ? (
                                  <SearchableDropdown
                                    value={d.category}
                                    onValueChange={(v) => updateDraft(row.rowKey, { category: v })}
                                    options={categories.map((cat) => ({ value: cat, label: cat }))}
                                    placeholder="Category (optional)"
                                    searchPlaceholder="Search category…"
                                    emptyText="No category found."
                                  />
                                ) : (
                                  <Input
                                    value={d.category}
                                    onChange={(e) => updateDraft(row.rowKey, { category: e.target.value })}
                                    placeholder="Category (optional)"
                                    className="h-8 text-xs"
                                  />
                                )
                              ) : (
                                <span className="text-xs text-slate-700 font-medium truncate max-w-full">
                                  {d.category || "—"}
                                </span>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setExpandedKey(isExpanded ? null : row.rowKey)}
                                className="h-6 px-1.5 -ml-1.5 text-[11px] text-slate-600"
                              >
                                {isExpanded ? <ChevronUp className="h-3 w-3 mr-1" /> : <ChevronDown className="h-3 w-3 mr-1" />}
                                More details
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>

                        {isExpanded && (
                          <TableRow key={`${row.rowKey}::details`} className="bg-slate-50/60">
                            <TableCell colSpan={7} className="p-3">
                              <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-xs">
                                <div>
                                  <Label className="text-[11px]">Unit</Label>
                                  <Input
                                    value={d.unit}
                                    onChange={(e) => updateDraft(row.rowKey, { unit: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div>
                                  <Label className="text-[11px]">Subcategory</Label>
                                  <Input
                                    value={d.subcategory}
                                    onChange={(e) => updateDraft(row.rowKey, { subcategory: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div>
                                  <Label className="text-[11px]">Brand</Label>
                                  <Input
                                    value={d.brandname}
                                    onChange={(e) => updateDraft(row.rowKey, { brandname: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div>
                                  <Label className="text-[11px]">Model No.</Label>
                                  <Input
                                    value={d.modelnumber}
                                    onChange={(e) => updateDraft(row.rowKey, { modelnumber: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div>
                                  <Label className="text-[11px]">HSN Code</Label>
                                  <Input
                                    value={d.hsn_code}
                                    onChange={(e) => updateDraft(row.rowKey, { hsn_code: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div>
                                  <Label className="text-[11px]">SAC Code</Label>
                                  <Input
                                    value={d.sac_code}
                                    onChange={(e) => updateDraft(row.rowKey, { sac_code: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                                <div className="col-span-2 md:col-span-6">
                                  <Label className="text-[11px]">Technical Specification</Label>
                                  <Input
                                    value={d.technicalspecification}
                                    onChange={(e) => updateDraft(row.rowKey, { technicalspecification: e.target.value })}
                                    className="h-7 text-xs mt-1"
                                  />
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            <div className="flex items-center gap-2 text-xs text-muted-foreground bg-slate-50 border rounded-md px-3 py-2">
              <Info className="h-4 w-4 text-slate-500 shrink-0" />
              <span>
                Only approved requests update Materials Master. Rejected requests preserve all existing rates &amp; records,
                and every decision is logged in Approval History.
              </span>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={submitting || loading || selectedEligibleKeys.length === 0}
            className="bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Submit Selected for Approval ({selectedEligibleKeys.length})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
