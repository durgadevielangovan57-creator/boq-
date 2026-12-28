import React, { useEffect, useState, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { Reorder, useDragControls } from "framer-motion";
import { Layout } from "@/components/layout/Layout";
import { Card, CardHeader, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { fuzzySearch, cn } from "@/lib/utils";
import XLSX from 'xlsx-js-style';
import { useLocation, useSearch } from "wouter";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { computeBoq } from "@/lib/boqCalc";
import { useAuth } from "@/lib/auth-context";
import { useAccess } from "@/lib/access";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";


import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { DeleteConfirmationDialog } from "@/components/ui/DeleteConfirmationDialog";
import SyncToPmsButton from "@/components/SyncToPmsButton";
import {
  Trash2,
  Copy,
  GripVertical,
  GripHorizontal,
  Eye,
  EyeOff,
  Edit2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Briefcase,
  Package,
  TrendingUp,
  MapPin,
  IndianRupee,
  Lock,
  LayoutTemplate,
  Edit3,
  CheckCircle2,
  Clock,
  Search,
  Plus,
  X,
  Maximize2,
  Minimize2,
  Settings2,
  Share2,
  Users,
  Unlock,
  Type,
  Mail,
  Download,
  Save,
  RefreshCw,
  BarChart3,
  ArrowRightLeft,
  Eraser,
  Percent,
  History,
  Star,
  GitMerge,
  Check,
  FolderOpen,
  Filter,
} from "lucide-react";
import { BoqAnalysisDialog } from "@/components/BoqAnalysisDialog";
import { RateSuggestionPopover } from "@/components/RateSuggestionPopover";
import { VersionCompareModal } from "@/components/VersionCompareModal";
import { VersionHistoryModal } from "@/components/ui/VersionHistoryModal";
import BoqTabBar from "@/components/BoqTabBar";
import { clusterItems, groupDetails, mergeTableRows } from "@/lib/combinedProducts";
import { BomBoqTransferButtons } from "@/components/BomBoqTransfer";
import BoqApprovalsPanel from "@/components/BoqApprovalsPanel";

/** Helper to generate Excel-style column names (A, B, C... Z, AA, AB...) */
const getExcelColumnName = (n: number) => {
  let name = "";
  while (n >= 0) {
    name = String.fromCharCode((n % 26) + 65) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
};

// ─── Shared helpers ──────────────────────────────────────────────────────────
const applyOperator = (base: number, mult: number, op: string) => {
  if (op === "%") return base * (mult / 100);
  if (op === "*") return base * mult;
  if (op === "/") return mult !== 0 ? base / mult : 0;
  return base + mult; // "+"
};

type SrcCtx = {
  totalVal: number; rate: number; qty: number;
  overrideRate: number; overrideTotal: number;
  rowCalc: Record<string, number>;
  customVals: Record<string, string>;
};

const resolveSource = (src: string, ctx: SrcCtx): number => {
  if (src === "Total Value (₹)") return ctx.totalVal;
  if (src === "Rate / Unit") return ctx.rate;
  if (src === "Qty") return ctx.qty;
  if (src === "Override Rate") return ctx.overrideRate;
  if (src === "Override Total") return ctx.overrideTotal;
  if (ctx.rowCalc[src] !== undefined) return ctx.rowCalc[src];
  return parseFloat(ctx.customVals[src] || "0") || 0;
};

// Returns true only for the "Supply Rate" / "Labour Rate" pair, and only when
// their combined percentage EXCEEDS 100% for this row (under 100% is not flagged).
const isSupplyLabourExceeding = (itemCols: any[], colName: string): boolean => {
  const normalizedTarget = (colName || "").trim().toLowerCase();
  if (normalizedTarget !== "supply rate" && normalizedTarget !== "labour rate" && normalizedTarget !== "labor rate") {
    return false;
  }

  const supplyCol = itemCols.find(c => (c.name || "").trim().toLowerCase() === "supply rate");
  const labourCol = itemCols.find(c => {
    const n = (c.name || "").trim().toLowerCase();
    return n === "labour rate" || n === "labor rate";
  });
  if (!supplyCol || !labourCol) return false;

  const sum = (Number(supplyCol.percentageValue) || 0) + (Number(labourCol.percentageValue) || 0);
  return sum > 100.01; // strictly exceeds 100%, with a tiny tolerance for float rounding
};

// Hard-caps whatever the user types into "Supply Rate" / "Labour Rate" so the two can
// never add up to more than 100% for a given row. e.g. if Supply Rate is already 60,
// Labour Rate can be at most 40 (and vice-versa). Any other column, or either column
// when its counterpart doesn't exist, is returned unchanged.
const clampSupplyLabourPercent = (itemCols: any[], colName: string, proposedValue: number): number => {
  const normalizedTarget = (colName || "").trim().toLowerCase();
  const isSupply = normalizedTarget === "supply rate";
  const isLabour = normalizedTarget === "labour rate" || normalizedTarget === "labor rate";
  if (!isSupply && !isLabour) return proposedValue;

  const supplyCol = itemCols.find(c => (c.name || "").trim().toLowerCase() === "supply rate");
  const labourCol = itemCols.find(c => {
    const n = (c.name || "").trim().toLowerCase();
    return n === "labour rate" || n === "labor rate";
  });
  if (!supplyCol || !labourCol) return proposedValue; // counterpart column doesn't exist — nothing to cap against

  const otherValue = isSupply
    ? (Number(labourCol.percentageValue) || 0)
    : (Number(supplyCol.percentageValue) || 0);

  const maxAllowed = Math.max(0, 100 - otherValue);
  if (proposedValue < 0) return 0;
  if (proposedValue > maxAllowed) return maxAllowed;
  return proposedValue;
};

/**
 * Detect whether every material / step11 line in the item has unit "LS".
 * This mirrors the per-line LS check the BOM card already does
 * (`isLumpSumLine` in BoqItemCard) so Finalize BOQ agrees with Generate BOM.
 */
const isAllLinesLS = (td: any): boolean => {
  const lines: any[] =
    (Array.isArray(td?.materialLines) && td.materialLines.length > 0)
      ? td.materialLines
      : (Array.isArray(td?.step11_items) ? td.step11_items : []);
  return lines.length > 0 && lines.every((l: any) =>
    String(l?.unit || "").trim().toLowerCase() === "ls"
  );
};

// Computes an item's total the normal way (materialLines + target, or
// step11 items), ignoring is_lump_sum entirely. Used only to take a
// one-time snapshot the moment an item becomes LS — see the freeze
// effect near the boqItems/productUnits state below.
const computeNaturalItemTotal = (td: any): number => {
  const step11 = Array.isArray(td?.step11_items) ? td.step11_items : [];
  if (td?.targetRequiredQty !== undefined && td?.targetRequiredQty !== null) {
    if (td.materialLines) {
      const res = computeBoq(td.configBasis, td.materialLines, td.targetRequiredQty);
      const manualTotal = step11.filter((it: any) => it.manual).reduce((s: number, it: any) =>
        s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
      return res.grandTotal + manualTotal;
    }
    return step11.reduce((s: number, it: any) => s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
  }
  return step11.reduce((s: number, it: any) => s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
};

// NEW (additive): LS-aware total used ONLY when taking the one-time
// ls_frozen_total snapshot. The BOM page (BoqItemCard `isLumpSumLine`) treats
// any material line whose unit is "LS" as a fixed quantity of 1, but
// computeBoq() scales every line by the project qty, so the snapshot used to
// come out higher than the BOM (e.g. False Ceiling 22,015 vs 10,370).
// This helper prices LS lines at qty 1 and lets computeBoq() handle only the
// remaining lines, so the snapshot matches the BOM. computeBoq and
// computeNaturalItemTotal are intentionally left unchanged.
const computeLsAwareItemTotal = (td: any): number => {
  try {
    const lines: any[] = Array.isArray(td?.materialLines) ? td.materialLines : [];
    const hasTarget = td?.targetRequiredQty !== undefined && td?.targetRequiredQty !== null;
    const isLsLine = (l: any) => String(l?.unit || "").trim().toLowerCase() === "ls";
    // Only deviate from the existing calculation when there is at least one LS
    // line that sits alongside non-LS lines in a materialLines-based item.
    if (!hasTarget || lines.length === 0 || !lines.some(isLsLine) || lines.every(isLsLine)) {
      return computeNaturalItemTotal(td);
    }
    const step11 = Array.isArray(td?.step11_items) ? td.step11_items : [];
    const nonLs = lines.filter((l: any) => !isLsLine(l));
    const lsLines = lines.filter(isLsLine);
    const res = computeBoq(td.configBasis, nonLs, td.targetRequiredQty);
    const lsTotal = lsLines.reduce((s: number, l: any) =>
      s + (Number(l.supplyRate) || 0) + (Number(l.installRate) || 0), 0);
    const manualTotal = step11.filter((it: any) => it.manual).reduce((s: number, it: any) =>
      s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
    return res.grandTotal + lsTotal + manualTotal;
  } catch {
    return computeNaturalItemTotal(td);
  }
};

// LS-aware replacement for computeBoq() when computing item totals in Finalize BOQ.
// computeBoq() scales every line by target/base (so an "LS" line with baseQty 4
// on a 22-nos item becomes 8 units), but the BOM (Generate BOM page + BOM export)
// prices every non-frozen "LS" line at exactly 1. This wrapper makes Finalize BOQ
// totals agree with the BOM. Frozen (freeze_and_edit) lines and items where every
// line is LS keep the existing computeBoq behaviour.
const computeBoqLsAware = (basis: any, lines: any[], target: number) => {
  const all: any[] = Array.isArray(lines) ? lines : [];
  const isLs = (l: any) => String(l?.unit || "").trim().toLowerCase() === "ls";
  const isFrozen = (l: any) => l?.freezeAndEdit === true || l?.freeze_and_edit === true
    || l?.freezeAndEdit === "true" || l?.freeze_and_edit === "true"
    || l?.freezeAndEdit === 1 || l?.freeze_and_edit === 1;
  const flatLs = all.filter((l) => isLs(l) && !isFrozen(l));
  if (flatLs.length === 0 || all.every(isLs)) return computeBoq(basis, all, target);
  const rest = all.filter((l) => !(isLs(l) && !isFrozen(l)));
  const res = computeBoq(basis, rest, target);
  const lsTotal = flatLs.reduce((sum: number, l: any) => {
    let rate = (Number(l.supplyRate) || 0) + (Number(l.installRate) || 0);
    if (l.original_rate !== undefined && l.original_rate !== null && l.rate_amendment_status !== "approved") {
      rate = Number(l.original_rate) || rate;
    }
    return sum + rate;
  }, 0);
  const grandTotal = res.grandTotal + lsTotal;
  return { ...res, grandTotal, ratePerUnit: Number(target) > 0 ? grandTotal / Number(target) : 0 };
};

const getItemMetrics = (td: any) => {
  const step11 = Array.isArray(td.step11_items) ? td.step11_items : [];
  let itemTotal = 0, itemQty = 0;
  if (td.targetRequiredQty !== undefined && td.targetRequiredQty !== null) {
    if (td.materialLines) {
      const res = computeBoqLsAware(td.configBasis, td.materialLines, td.targetRequiredQty);
      const manualTotal = step11.filter((it: any) => it.manual).reduce((s: number, it: any) =>
        s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
      itemTotal = res.grandTotal + manualTotal;
    } else {
      itemTotal = step11.reduce((s: number, it: any) =>
        s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
    }
    itemQty = td.targetRequiredQty;
  } else {
    itemTotal = step11.reduce((s: number, it: any) =>
      s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
    itemQty = step11[0]?.qty || 0;
  }
  let finalRate = itemQty > 0 ? itemTotal / itemQty : itemTotal;

  if (td.is_lump_sum || isAllLinesLS(td)) {
    // qty becomes 1, but the amount must stay exactly what it was when
    // Convert to LS was ticked, not whatever itemTotal just came out to
    // for this row's current targetRequiredQty.
    itemQty = 1;
    itemTotal = td.ls_frozen_total !== undefined ? Number(td.ls_frozen_total) : itemTotal;
    finalRate = itemTotal;
  }

  if (td.use_standard_rate && td.materialLines) {
    try {
      const baseQty = Number(td.configBasis?.baseRequiredQty || 1);
      const resBase = computeBoq({ ...td.configBasis, wastagePctDefault: 0 }, td.materialLines.map((l: any) => ({ ...l, applyWastage: false })), baseQty);
      // CHANGED: use the BOM's saved total_cost for Fixed Rate items so BOQ matches BOM
      const savedTotalCost = Number(td.total_cost ?? td.configBasis?.total_cost ?? 0);
      finalRate = savedTotalCost > 0 ? savedTotalCost / baseQty : resBase.grandTotal / baseQty;
      itemTotal = finalRate * itemQty;
    } catch { }
  } else if (td.use_fixed_rate) {
    finalRate = Number(td.fixed_rate || 0);
    itemTotal = finalRate * itemQty;
  }
  return { itemTotal, itemQty, itemRate: finalRate, step11 };
};

/**
 * Single source of truth for the quantity used anywhere in Finalize BOQ
 * (display, totals, exports, PDF).
 *
 * Priority (highest first):
 *   1. Lump sum (explicit `is_lump_sum` flag OR unit typed as "ls") → always 1.
 *   2. `productQuantities` (live in-memory state for this item) — this is
 *      always kept in sync: it is (re)seeded from the BOM's `targetRequiredQty`
 *      every time the item is loaded (see the `restoredQtys` / new-item
 *      restore logic below), and only ever changes after that when the user
 *      *directly* types into the Qty cell. So on a fresh load it reflects
 *      the current BOM value, and if the user edits it, their edit is
 *      respected — the field stays fully editable, same as before.
 *   3. BOM-driven qty (`targetRequiredQty`) as a fallback for the brief
 *      moment before `productQuantities` has been seeded.
 *   4. Fallback to the first step11 item's qty, or 0.
 */

const getEffectiveQty = (
  td: any,
  itemId: string,
  productQuantities: { [id: string]: string },
  productUnits: { [id: string]: string },
  fallbackQty: number
): number => {
  const isLumpSum = td?.is_lump_sum === true
    || productUnits[itemId]?.toLowerCase() === 'ls'
    || isAllLinesLS(td);
  if (isLumpSum) return 1;
  const manualQtyStr = productQuantities[itemId];
  if (manualQtyStr !== undefined) return parseFloat(manualQtyStr) || 0;
  if (td?.targetRequiredQty !== undefined && td?.targetRequiredQty !== null) {
    return Number(td.targetRequiredQty);
  }
  return Number(fallbackQty) || 0;
};
// ─────────────────────────────────────────────────────────────────────────────

/** Parse a product image field which may be a plain URL or a JSON-serialised array of URLs */
const parseProductImage = (imageField: string | null | undefined): string | null => {
  if (!imageField) return null;
  try {
    if (imageField.startsWith('[')) {
      const arr = JSON.parse(imageField);
      return Array.isArray(arr) && arr.length > 0 ? String(arr[0]) : null;
    }
    return imageField;
  } catch {
    return imageField;
  }
};

type Project = {
  id: string;
  name: string;
  client: string;
  budget: string;
  location?: string;
  status?: string;
  project_status?: string;
};

const PROJECT_STATUSES: { value: string; label: string; color: string }[] = [
  { value: 'started', label: 'Started', color: 'bg-blue-100 text-blue-700' },
  { value: 'in_progress', label: 'In Progress', color: 'bg-amber-100 text-amber-700' },
  { value: 'bom_stage', label: 'BOM Stage', color: 'bg-cyan-100 text-cyan-700' },
  { value: 'boq_stage', label: 'BOQ Stage', color: 'bg-indigo-100 text-indigo-700' },
  { value: 'client_approval', label: 'Client Approval', color: 'bg-purple-100 text-purple-700' },
  { value: 'work_in_execution', label: 'Work in Execution', color: 'bg-green-100 text-green-700' },
  { value: 'finance', label: 'Finance', color: 'bg-teal-100 text-teal-700' },
  { value: 'hold', label: 'On Hold', color: 'bg-orange-100 text-orange-700' },
  { value: 'cancelled', label: 'Cancelled', color: 'bg-red-100 text-red-700' },
  { value: 'closed', label: 'Closed', color: 'bg-gray-200 text-gray-600' },
];
const getProjectStatusMeta = (s?: string) => PROJECT_STATUSES.find(x => x.value === s) ?? { label: s || 'Started', color: 'bg-blue-100 text-blue-700' };

type BOQVersion = {
  id: string;
  project_id: string;
  version_number: number;
  status: "draft" | "submitted" | "pending_approval" | "approved" | "rejected" | "edit_requested";
  is_locked?: boolean;
  type: "bom" | "boq";
  created_at: string;
  updated_at: string;
  project_name?: string;
  project_client?: string;
  project_location?: string;
  is_disabled?: boolean;
  is_boq_submission?: boolean;
  is_last_final?: boolean;
  source_version_id?: string | null;
};

type BOMItem = {
  id: string;
  estimator: string;
  session_id: string;
  table_data: any;
  created_at: string;
};

type Product = {
  id: string;
  name: string;
  code: string;
  category?: string;
  subcategory?: string;
  description?: string;
  category_name?: string;
  subcategory_name?: string;
  tax_code_type?: string;
  tax_code_value?: string;
  hsn_code?: string;
  sac_code?: string;
};

type BOQTemplate = {
  id: string;
  name: string;
  config: any;
  created_at: string;
  updated_at: string;
};

type Step11Item = {
  id?: string;
  s_no?: number;
  bill_no?: string;
  estimator?: string;
  group_id?: string;
  title?: string;
  description?: string;
  unit?: string;
  qty?: number;
  supply_rate?: number;
  install_rate?: number;
  [key: string]: any;
};

type DraggableHeaderColProps = { col: any; idx: number; isVersionSubmitted: boolean; allCols: any[]; getExcelColumnName: (n: number) => string; handleGlobalCalculation: any; globalColSettings: any; handleHideColumn: any; boqItems: any[]; customColumns: any; customColumnValues: any; saveItemLayout: any; toast: any; setCustomColumns: any; setCustomColumnValues: any; openDeleteConfirm: (title: string, itemName: string, onConfirm: (action: "archive" | "trash") => void) => void; handleClearColumnFormula: (colName: string) => void; handleApplyColumnFormula: (colName: string) => void; startResize?: (colKey: string, e: React.MouseEvent) => void; autoFitColumn?: (colKey: string) => void; versionId?: string | null; };

const DraggableHeaderCol = ({
  col,
  idx,
  isVersionSubmitted,
  allCols,
  getExcelColumnName,
  handleGlobalCalculation,
  globalColSettings,
  handleHideColumn,
  boqItems,
  customColumns,
  customColumnValues,
  saveItemLayout,
  toast,
  setCustomColumns,
  setCustomColumnValues,
  setGlobalColSettings,
  openDeleteConfirm,
  handleClearColumnFormula,
  handleApplyColumnFormula,
  startResize,
  autoFitColumn,
  versionId
}: DraggableHeaderColProps & { setGlobalColSettings: any }) => {
  const controls = useDragControls();
  // Tracks the VAL % at the moment the field was focused, so we can log ONE
  // Change Log entry on blur (the actual completed edit) instead of one per
  // keystroke while the user is typing.
  const globalValAtFocusRef = useRef<number | null>(null);

  const handleRenameColumn = async () => {
    const oldName = col.name;
    const newName = window.prompt(`Enter new name for column "${oldName}":`, oldName);
    if (!newName || newName === oldName) return;

    // Check for duplicates
    if (allCols.some(c => c.name === newName)) {
      toast({ title: "Error", description: "Column name already exists", variant: "destructive" });
      return;
    }

    // 1. Update Global Settings ONCE (outside the loop)
    if (globalColSettings[oldName] !== undefined || Object.values(globalColSettings).some((s: any) => s.baseSource === oldName || s.multiplierSource === oldName)) {
      setGlobalColSettings((prev: any) => {
        const next = { ...prev };
        if (next[oldName] !== undefined) {
          next[newName] = next[oldName];
          delete next[oldName];
        }
        // Also update dependent references in other global settings
        Object.keys(next).forEach(key => {
          if (next[key].baseSource === oldName) next[key].baseSource = newName;
          if (next[key].multiplierSource === oldName) next[key].multiplierSource = newName;
        });
        return next;
      });
    }

    const nextColsMap: any = {};
    const nextValsMap: any = {};
    const updates = boqItems.map(item => {
      // 2. Update column definitions and dependent references
      const itemCols = [...(customColumns[item.id] || [])].map(c => {
        let newC = { ...c };
        if (newC.baseSource === oldName) newC.baseSource = newName;
        if (newC.multiplierSource === oldName) newC.multiplierSource = newName;
        return newC;
      });

      const colIdx = itemCols.findIndex(c => c.name === oldName);
      if (colIdx !== -1) {
        // Update column definition name
        itemCols[colIdx] = { ...itemCols[colIdx], name: newName };
      } else {
        return Promise.resolve();
      }

      // 3. Update values
      const itemValues = { ...(customColumnValues[item.id] || {}) };
      Object.keys(itemValues).forEach(r => {
        const ri = parseInt(r);
        const rowVals = { ...(itemValues[ri] || {}) };
        if (rowVals[oldName] !== undefined) {
          rowVals[newName] = rowVals[oldName];
          delete rowVals[oldName];
        }
        itemValues[ri] = rowVals;
      });

      nextColsMap[item.id] = itemCols;
      nextValsMap[item.id] = itemValues;

      return saveItemLayout(item.id, itemCols, itemValues);
    });

    setCustomColumns((prev: any) => ({ ...prev, ...nextColsMap }));
    setCustomColumnValues((prev: any) => ({ ...prev, ...nextValsMap }));

    await Promise.all(updates);
    toast({ title: "Column Renamed", description: `"${oldName}" is now "${newName}"` });
  };

  return (
    <Reorder.Item
      key={col.name}
      value={col}
      as="th"
      dragListener={false}
      dragControls={controls}
      className={`border-r border-gray-200 px-2 py-2 text-left min-w-[130px] group relative bg-white text-slate-900 ${col.isTotal ? "font-semibold" : ""} col-${col.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-1 overflow-hidden">
          <div className="flex items-center gap-1.5 overflow-hidden">
            {!isVersionSubmitted && (
              <GripHorizontal
                size={12}
                className="text-slate-400 cursor-grab active:cursor-grabbing flex-shrink-0"
                onPointerDown={(e) => controls.start(e)}
              />
            )}
            <span className="truncate font-black text-[11px] uppercase tracking-normal text-slate-800">{col.name}</span>
          </div>
          {!isVersionSubmitted && (
            <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
              <button
                onClick={async () => {
                  if (!confirm(`Clone "${col.name}"?`)) return;
                  const newColName = `${col.name} (Copy)`;
                  const updates = boqItems.map(item => {
                    const itemCols = customColumns[item.id] || [];
                    const nextCols = [...itemCols, { ...col, name: newColName }];
                    const itemValues = { ...(customColumnValues[item.id] || {}) };
                    Object.keys(itemValues).forEach(r => {
                      const ri = parseInt(r);
                      const rowVals = { ...(itemValues[ri] || {}) };
                      if (rowVals[col.name] !== undefined) rowVals[newColName] = rowVals[col.name];
                      itemValues[ri] = rowVals;
                    });
                    setCustomColumns((prev: any) => ({ ...prev, [item.id]: nextCols }));
                    setCustomColumnValues((prev: any) => ({ ...prev, [item.id]: itemValues }));
                    return saveItemLayout(item.id, nextCols, itemValues);
                  });
                  await Promise.all(updates);
                }}
                className="text-gray-400 hover:text-blue-500"
              ><Copy size={10} /></button>
              <button
                onClick={handleRenameColumn}
                className="text-gray-400 hover:text-green-500"
                title="Rename Column"
              >
                <Edit2 size={10} />
              </button>
              <button onClick={() => handleHideColumn(col.name, true)} className="text-gray-400 hover:text-orange-500"><EyeOff size={10} /></button>
              {!(col as any).isTotal && (
                ((col as any).isPercentage || ((col as any).baseSource && (col as any).baseSource !== "manual")) ? (
                  <button
                    onClick={() => handleClearColumnFormula(col.name)}
                    className="text-gray-400 hover:text-amber-500"
                    title="Clear Formula — reset this column to manual entry"
                  >
                    <Eraser size={10} />
                  </button>
                ) : (
                  <button
                    onClick={() => handleApplyColumnFormula(col.name)}
                    className="text-gray-400 hover:text-purple-500"
                    title="Add Formula — enable auto-calculations for this column"
                  >
                    <Percent size={10} />
                  </button>
                )
              )}
              <button
                onClick={() => {
                  openDeleteConfirm(`Delete Column "${col.name}"?`, col.name, async (action: "archive" | "trash") => {
                    const updates = boqItems.map(item => {
                      const nextCols = (customColumns[item.id] || []).filter((c: any) => c.name !== col.name);
                      const itemValues = { ...(customColumnValues[item.id] || {}) };
                      Object.keys(itemValues).forEach(r => {
                        const ri = parseInt(r);
                        const rowVals = { ...itemValues[ri] };
                        delete rowVals[col.name];
                        itemValues[ri] = rowVals;
                      });
                      setCustomColumns((prev: any) => ({ ...prev, [item.id]: nextCols }));
                      setCustomColumnValues((prev: any) => ({ ...prev, [item.id]: itemValues }));
                      return saveItemLayout(item.id, nextCols, itemValues);
                    });
                    await Promise.all(updates);
                    toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: `Column "${col.name}" removed.` });
                  });
                }}
                className="text-gray-400 hover:text-red-500"
              ><Trash2 size={10} /></button>
            </div>
          )}
        </div>

        {(col as any).isPercentage && !isVersionSubmitted && (
          <div className="mt-0.5 pt-0.5 border-t border-purple-200/40 flex flex-col gap-0.5">
            <div className="flex items-center gap-1 overflow-hidden h-4">
              <span className="text-[6px] font-bold text-gray-400 shrink-0">B:</span>
              <select
                className="bg-white/60 text-[8px] font-bold text-purple-700 uppercase px-0.5 py-0 rounded border border-purple-200/50 outline-none h-3.5 w-full truncate"
                value={globalColSettings[col.name]?.baseSource || ((col as any).isPercentage ? "Total Value (₹)" : "manual")}
                onChange={(e) => handleGlobalCalculation(col.name, globalColSettings[col.name]?.baseValue || 0, globalColSettings[col.name]?.percentageValue || 0, e.target.value, globalColSettings[col.name]?.operator || "%", globalColSettings[col.name]?.multiplierSource || "manual")}
              >
                <option value="manual">Fixed</option>
                <option value="Rate / Unit">I: Rate</option>
                <option value="Unit">G: Unit</option>
                <option value="Qty">H: Qty</option>
                <option value="Total Value (₹)">J: Total</option>
                <option value="Override Rate">K: O.Rate</option>
                <option value="Override Total">L: O.Total</option>
                {allCols.filter(c => c.name !== col.name).map((c) => {
                  const ci = allCols.findIndex(cc => cc.name === c.name);
                  return <option key={c.name} value={c.name}>{getExcelColumnName(ci + 12)}: {c.name.substring(0, 8)}</option>;
                })}
              </select>
              <select
                className="bg-white/60 text-[8px] font-bold text-purple-700 px-0.5 rounded border border-purple-200/50 outline-none h-3.5"
                value={globalColSettings[col.name]?.operator || "%"}
                onChange={(e) => handleGlobalCalculation(col.name, globalColSettings[col.name]?.baseValue || 0, globalColSettings[col.name]?.percentageValue || 0, globalColSettings[col.name]?.baseSource || ((col as any).isPercentage ? "Total Value (₹)" : "manual"), e.target.value, globalColSettings[col.name]?.multiplierSource || "manual")}
              >
                <option value="%">%</option><option value="*">×</option><option value="/">÷</option><option value="+">+</option>
              </select>
            </div>
            <div className="flex items-center gap-1 overflow-hidden h-4">
              <select
                className="bg-white/60 text-[8px] font-bold text-purple-700 uppercase px-0.5 rounded border border-purple-200/50 outline-none h-3.5 w-full truncate"
                value={globalColSettings[col.name]?.multiplierSource || "manual"}
                onChange={(e) => handleGlobalCalculation(col.name, globalColSettings[col.name]?.baseValue || 0, globalColSettings[col.name]?.percentageValue || 0, globalColSettings[col.name]?.baseSource || ((col as any).isPercentage ? "Total Value (₹)" : "manual"), globalColSettings[col.name]?.operator || "%", e.target.value)}
              >
                <option value="manual">Val</option>
                <option value="Rate / Unit">I: Rate</option>
                <option value="Unit">G: Unit</option>
                <option value="Qty">H: Qty</option>
                <option value="Total Value (₹)">J: Total</option>
                <option value="Override Rate">K: O.Rate</option>
                <option value="Override Total">L: O.Total</option>
                {allCols.filter(c => c.name !== col.name).map((c) => {
                  const ci = allCols.findIndex(cc => cc.name === c.name);
                  return <option key={c.name} value={c.name}>{getExcelColumnName(ci + 12)}: {c.name.substring(0, 8)}</option>;
                })}
              </select>
              {(!globalColSettings[col.name]?.multiplierSource || globalColSettings[col.name]?.multiplierSource === "manual") ? (
                <div className="relative flex items-center shrink-0">
                  <input
                    type="number"
                    className="w-8 focus:w-16 bg-white text-[8px] focus:text-[10px] font-bold text-gray-700 px-0.5 rounded border border-purple-200 focus:border-2 focus:border-purple-500 h-3.5 focus:h-5 text-right transition-all duration-150 ease-out focus:relative focus:z-30 focus:shadow-md outline-none"
                    value={globalColSettings[col.name]?.percentageValue || 0}
                    onFocus={() => { globalValAtFocusRef.current = globalColSettings[col.name]?.percentageValue || 0; }}
                    onChange={(e) => handleGlobalCalculation(col.name, globalColSettings[col.name]?.baseValue || 0, parseFloat(e.target.value) || 0, globalColSettings[col.name]?.baseSource || ((col as any).isPercentage ? "Total Value (₹)" : "manual"), globalColSettings[col.name]?.operator || "%", "manual")}
                    onBlur={(e) => {
                      const oldVal = globalValAtFocusRef.current ?? 0;
                      const newVal = parseFloat(e.target.value) || 0;
                      if (versionId && oldVal !== newVal) {
                        apiFetch(`/api/boq-versions/${versionId}/log-field-change`, {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            field: `${col.name} (VAL %)`,
                            oldValue: oldVal,
                            newValue: newVal,
                            itemName: `Column: ${col.name}`,
                          }),
                        }).catch(() => { });
                      }
                      globalValAtFocusRef.current = null;
                    }}
                    onWheel={(e) => e.currentTarget.blur()}
                  />
                </div>
              ) : <div className="w-8 bg-gray-100 rounded border border-gray-200 h-3.5 shrink-0" />}

            </div>
          </div>
        )}
      </div>
      {startResize && autoFitColumn && (
        <div
          className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
          onMouseDown={(e) => startResize(col.name, e)}
          onDoubleClick={() => autoFitColumn(col.name)}
        />
      )}
    </Reorder.Item>
  );
};

const DEFAULT_COL_WIDTHS: Record<string, number> = {
  grip: 40,
  sno: 48,
  product: 256,
  description: 288,
  hsn: 96,
  sac: 96,
  unit: 96,
  qty: 112,
  rate: 128,
  system_total: 128,
  override_rate: 96,
  override_total: 128,
};

const measureText = (text: string, font: string) => {
  if (typeof document === "undefined") return 0;
  const span = document.createElement("span");
  span.style.font = font;
  span.style.visibility = "hidden";
  span.style.position = "absolute";
  span.style.whiteSpace = "nowrap";
  span.textContent = text;
  document.body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  document.body.removeChild(span);
  return width;
};

// Default category ordering: "Demolishing"-type categories go first, "Cleaning"-type
// categories go last, everything else stays alphabetical in between. This ONLY applies
// when there's no saved/user-defined order yet (or for brand-new categories that haven't
// been placed by the user) — once a user drags/reorders, that saved order always wins.
const isDemolitionCategory = (c: string) => /demoli(sh|tion)/i.test(c);
// Excludes anything already matched as Demolition, so a category name that happens to
// match both patterns (e.g. "Demolition & Cleaning") is only ever placed once, never
// counted as both — no duplicate entries possible.
const isCleaningCategory = (c: string) => /clean/i.test(c) && !isDemolitionCategory(c);
const sortCategoriesDefault = (cats: string[]): string[] => {
  const demolition = cats.filter(isDemolitionCategory).sort();
  const cleaning = cats.filter(isCleaningCategory).sort();
  const rest = cats.filter(c => !isDemolitionCategory(c) && !isCleaningCategory(c)).sort();
  return [...demolition, ...rest, ...cleaning];
};

// Folds any category NOT already in `existingOrder` into it, without touching the
// position of anything that's already there. New Demolishing-type categories are
// pinned to the very front and new Cleaning-type categories to the very back — the
// same rule sortCategoriesDefault applies for a first-time order — so this rule keeps
// holding even after an order has been saved/reordered, instead of only applying once.
// Categories the user has already placed (dragged, arrow-nudged, or previously saved)
// are never moved by this function.
const mergeCategoryOrder = (existingOrder: string[], allCats: string[]): string[] => {
  const existingSet = new Set(existingOrder);
  const ordered = existingOrder.filter(c => allCats.includes(c));
  const newCats = allCats.filter(c => !existingSet.has(c));
  const newDemolition = newCats.filter(isDemolitionCategory).sort();
  const newCleaning = newCats.filter(isCleaningCategory).sort();
  const newRest = newCats.filter(c => !isDemolitionCategory(c) && !isCleaningCategory(c)).sort();
  return [...newDemolition, ...ordered, ...newRest, ...newCleaning];
};

const CategoryReorderItem = ({
  cat,
  isVersionSubmitted,
  activeVersionId,
  selectedProjectId,
  latestCategoryOrderRef,
  toast,
  categoryFilter,
  setCategoryFilter,
  boqItems,
  categoryOrder,
  setCategoryOrder
}: any) => {
  const controls = useDragControls();
  return (
    <Reorder.Item
      key={cat}
      value={cat}
      as="div"
      dragListener={false}
      dragControls={controls}
      onDragEnd={() => {
        if (activeVersionId && selectedProjectId && !isVersionSubmitted) {
          apiFetch(`/api/boq-versions/${activeVersionId}/category-order`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ categoryOrder: latestCategoryOrderRef.current })
          }).then(resp => {
            if (resp.ok) {
              toast({ title: "Success", description: "Category order updated" });
            } else {
              toast({ title: "Error", description: "Failed to save category order", variant: "destructive" });
            }
          }).catch(err => {
            console.error("Failed to save category order:", err);
            toast({ title: "Error", description: "Failed to save category order", variant: "destructive" });
          });
        }
      }}
      className={`flex items-center gap-1.5 text-[10px] font-bold px-4 py-2 uppercase tracking-wider rounded-md transition-all shrink-0 ${categoryFilter === cat ? "bg-white text-blue-600 shadow-sm" : "text-slate-600 hover:bg-slate-50"} cursor-default`}
      onClick={() => setCategoryFilter(cat)}
    >
      {!isVersionSubmitted && (
        <GripVertical
          className="h-3 w-3 text-slate-400 cursor-grab active:cursor-grabbing shrink-0"
          onPointerDown={(e) => {
            e.stopPropagation();
            controls.start(e);
          }}
        />
      )}
      <span>
        {cat} ({boqItems.filter((i: any) => {
          let td = i.table_data;
          if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
          return td.category === cat || td.category_name === cat;
        }).length})
      </span>
      {!isVersionSubmitted && (
        <div className="flex gap-0.5 ml-2 border-l pl-2 border-slate-200">
          <button onClick={(e) => {
            e.stopPropagation();
            const prev = [...categoryOrder];
            const idx = prev.indexOf(cat);
            if (idx > 0) {
              const temp = prev[idx]; prev[idx] = prev[idx - 1]; prev[idx - 1] = temp;
              setCategoryOrder(prev);
              setTimeout(() => {
                if (activeVersionId) {
                  apiFetch(`/api/boq-versions/${activeVersionId}/category-order`, {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ categoryOrder: prev })
                  });
                }
              }, 50);
            }
          }} className="p-0.5 hover:bg-slate-200 rounded text-slate-500" title="Move Left">
            <ChevronLeft className="w-3 h-3" />
          </button>
          <button onClick={(e) => {
            e.stopPropagation();
            const prev = [...categoryOrder];
            const idx = prev.indexOf(cat);
            if (idx < prev.length - 1) {
              const temp = prev[idx]; prev[idx] = prev[idx + 1]; prev[idx + 1] = temp;
              setCategoryOrder(prev);
              setTimeout(() => {
                if (activeVersionId) {
                  apiFetch(`/api/boq-versions/${activeVersionId}/category-order`, {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ categoryOrder: prev })
                  });
                }
              }, 50);
            }
          }} className="p-0.5 hover:bg-slate-200 rounded text-slate-500" title="Move Right">
            <ChevronRight className="w-3 h-3" />
          </button>
        </div>
      )}
    </Reorder.Item>
  );
};

// A BOQ version that is locked, submitted, awaiting approval, approved or
// waiting on an edit request must never be changed by a BOM sync. Keep this in
// step with isVersionFrozen() in server/routes.ts (the server enforces it too).
const isBoqVersionFrozen = (v?: { status?: string; is_locked?: boolean } | null): boolean =>
  !!v && (v.is_locked === true || ["submitted", "pending_approval", "approved", "edit_requested"].includes(String(v.status || "")));

export default function FinalizeBoq() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [boqItems, setBoqItems] = useState<BOMItem[]>([]);
  const [bomVersions, setBomVersions] = useState<BOQVersion[]>([]);
  const [boqVersions, setBoqVersions] = useState<BOQVersion[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [bomFinalizeLocked, setBomFinalizeLocked] = useState(false);
  const [isSyncingFromBom, setIsSyncingFromBom] = useState(false);
  const [selectedBomVersionId, setSelectedBomVersionId] = useState<string | null>(null);
  const [selectedBoqVersionId, setSelectedBoqVersionId] = useState<string | null>(null);
  const [showFinalizedPicker, setShowFinalizedPicker] = useState(false);
  const [finalizedItems, setFinalizedItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [location, setLocation] = useLocation();
  // wouter's useLocation() only ever returns the PATH (e.g. "/finalize-bom"),
  // never the query string — that's a separate hook. The old code was
  // trying to read "?project=..." off of `location` itself, which never
  // contained it, so the very first restore-on-refresh attempt silently
  // did nothing. useSearch() is the hook that actually tracks "?...".
  const search = useSearch();
  const { toast } = useToast();
  const { user } = useAuth();
  // Custom roles (Roles & Permissions page):
  //  - WITHOUT "Approve" on Finalize BOQ  -> works like the finance team: submits for approval and
  //    can download only after an approver has approved it.
  //  - WITH "Approve" on BOM Approvals     -> can approve those submissions.
  // Users without a custom role (admin, finance_team, ...) are unchanged.
  const access = useAccess();
  const needsBoqApproval = access.restricted && !access.can("finalize_boq", "approve");
  const canApproveBoqSubmissions = access.restricted && access.can("bom_approvals", "approve");

  // ── Finalize BOQ: standalone "Approvals" icon + dialog (NEW, isolated) ──
  // Mirrors the icon + dialog pattern already on Generate BOM. The dialog
  // renders the exact BOQ Approvals page (search, sort, status/date filter,
  // tabs, bulk actions, full "View" preview with computed totals) via the
  // shared <BoqApprovalsPanel />, reused as-is from /admin/boq-approvals —
  // this block only owns the icon's badge count and the dialog open state,
  // and doesn't read or write any of the existing Finalize BOQ state.
  const [boqApprovalsQuickCount, setBoqApprovalsQuickCount] = useState(0);
  const [boqApprovalsQuickOpen, setBoqApprovalsQuickOpen] = useState(false);
  const canSeeBoqApprovalsQuickList = user?.role === 'admin' || user?.role === 'software_team' || canApproveBoqSubmissions;

  const fetchBoqApprovalsQuickCount = useCallback(async () => {
    if (!canSeeBoqApprovalsQuickList) return;
    try {
      const res = await apiFetch("/api/bom-approvals");
      if (res.ok) {
        const data = await res.json();
        const count = (data.approvals || []).filter((a: any) =>
          (a.type === 'boq' || a.is_boq_submission === true) &&
          ["submitted", "pending_approval", "edit_requested"].includes(a.status)
        ).length;
        setBoqApprovalsQuickCount(count);
      }
    } catch (err) {
      console.error("Failed to load Finalize BOQ approvals count:", err);
    }
  }, [canSeeBoqApprovalsQuickList]);

  useEffect(() => {
    if (!canSeeBoqApprovalsQuickList) return;
    fetchBoqApprovalsQuickCount();
    const interval = setInterval(fetchBoqApprovalsQuickCount, 30000);
    return () => clearInterval(interval);
  }, [canSeeBoqApprovalsQuickList, fetchBoqApprovalsQuickCount]);
  // --- Refresh persistence: keep the current project/BOM-version/BOQ-version
  // selection reflected in the URL so a hard refresh reopens the same view
  // instead of dropping back to the "select a project" state. See the two
  // effects below ("restore selection from URL on load" and "keep URL in
  // sync with selection") plus the pending-restore refs used inside
  // loadVersions() to apply the restored version ids once their lists load.
  const didInitialUrlRestoreRef = useRef(false);
  const pendingRestoreBomVersionIdRef = useRef<string | null>(null);
  const pendingRestoreBoqVersionIdRef = useRef<string | null>(null);
  const isFinanceTeam = user?.role === "finance_team" || needsBoqApproval; // "needs approval" level
  // A version may be downloaded by "needs approval" users once it is APPROVED and either came through
  // the finance submission flow OR was locked + approved directly by an admin.
  const isApprovedForDownload = (v: any) =>
    v?.status === "approved" && (v?.is_boq_submission === true || v?.is_locked === true);
  const dragControls = useDragControls();
  const [templates, setTemplates] = useState<BOQTemplate[]>([]);
  const [isSaveTemplateDialogOpen, setIsSaveTemplateDialogOpen] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState("");
  const [showDisabledVersionsDialog, setShowDisabledVersionsDialog] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // Cache of the products/materials catalog used to backfill HSN/SAC codes,
  // images, etc. onto BOQ items. This catalog is the same regardless of
  // which version is selected, so there's no reason to re-fetch these two
  // (slow, full-table) endpoints from scratch every single time
  // loadBoqItemsAndEdits runs — e.g. every time the auto-sync-from-BOM
  // effect bumps refreshKey after adding/updating a couple of items. We
  // fetch it once per page session and reuse it; the manual "Refresh" button
  // (handleRefreshBomData) clears this cache to force a fresh pull.
  const catalogCacheRef = useRef<{ productsById: Record<string, any>; materialsById: Record<string, any> } | null>(null);

  // Copy BOQ Settings (to another version) dialog state
  const [isCopySettingsDialogOpen, setIsCopySettingsDialogOpen] = useState(false);
  const [copySettingsSourceVersionId, setCopySettingsSourceVersionId] = useState<string>("");
  const [isCopyingSettings, setIsCopyingSettings] = useState(false);

  // BOM View floating panel state — shows the linked BOM version's items
  // without leaving Finalize BOQ.
  const [isBomViewOpen, setIsBomViewOpen] = useState(false);
  const [bomViewItems, setBomViewItems] = useState<any[]>([]);
  // Panel is anchored to the TOP-LEFT of the viewport by default (so a tall
  // item list never pushes it off-screen the way bottom-anchoring did).
  // bomViewPos is an x/y offset in px from that anchor, changed by dragging
  // the header. bomViewSize is the panel's own width/height, changed by
  // dragging the resize handle in the bottom-right corner.
  const BOM_VIEW_DEFAULT_SIZE = { width: 400, height: 560 };
  const BOM_VIEW_MIN_SIZE = { width: 300, height: 260 };
  const [bomViewPos, setBomViewPos] = useState({ x: 0, y: 0 });
  const [bomViewSize, setBomViewSize] = useState(BOM_VIEW_DEFAULT_SIZE);
  // Lets the user manage how big each item card renders inside the panel —
  // independent of the panel's own width/height (bomViewSize above, changed
  // by dragging the corner handle).
  const [bomViewCardSize, setBomViewCardSize] = useState<"sm" | "md" | "lg">("md");
  const BOM_VIEW_CARD_SIZE_STYLES: Record<"sm" | "md" | "lg", {
    name: string; label: string; stat: string; badge: string; sno: string; cellPad: string; rowPad: string;
  }> = {
    sm: { name: "text-[10.5px]", label: "text-[7px]", stat: "text-[10px]", badge: "text-[7px] px-1 py-0.5", sno: "text-[8px] h-3.5 min-w-[16px]", cellPad: "px-2 py-1", rowPad: "px-2 pt-1.5 pb-1.5" },
    md: { name: "text-[11.5px]", label: "text-[8px]", stat: "text-[11px]", badge: "text-[8px] px-1.5 py-0.5", sno: "text-[9px] h-4 min-w-[18px]", cellPad: "px-2 py-1.5", rowPad: "px-2.5 pt-2 pb-2" },
    lg: { name: "text-[13.5px]", label: "text-[9px]", stat: "text-[13px]", badge: "text-[9px] px-2 py-1", sno: "text-[10px] h-5 min-w-[20px]", cellPad: "px-2.5 py-2", rowPad: "px-3 pt-2.5 pb-2.5" },
  };
  const bomViewDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const bomViewResizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);

  const handleBomViewDragStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return; // left-click / primary touch only
    e.preventDefault();
    bomViewDragRef.current = { startX: e.clientX, startY: e.clientY, origX: bomViewPos.x, origY: bomViewPos.y };
    // Prevent the page from selecting text and force a "grabbing" cursor for
    // the whole document while dragging — without this the drag looks janky
    // because the mouse can leave the header and start highlighting text.
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "move";
    const onMove = (moveEv: MouseEvent) => {
      if (!bomViewDragRef.current) return;
      const { startX, startY, origX, origY } = bomViewDragRef.current;
      const nextX = origX + (moveEv.clientX - startX);
      const nextY = origY + (moveEv.clientY - startY);
      // Keep the header reachable on-screen, and never allow the panel to be
      // dragged back up over the top navbar — 0 is the anchor's own top-left
      // corner, so the panel can only move down/right from there, or partway
      // off the left edge while staying grabbable.
      setBomViewPos({
        x: Math.max(-200, Math.min(nextX, window.innerWidth - 120)),
        y: Math.max(0, Math.min(nextY, window.innerHeight - 60)),
      });
    };
    const onUp = () => {
      bomViewDragRef.current = null;
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [bomViewPos]);

  const handleBomViewResizeStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    bomViewResizeRef.current = { startX: e.clientX, startY: e.clientY, origW: bomViewSize.width, origH: bomViewSize.height };
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "nwse-resize";
    const onMove = (moveEv: MouseEvent) => {
      if (!bomViewResizeRef.current) return;
      const { startX, startY, origW, origH } = bomViewResizeRef.current;
      setBomViewSize({
        width: Math.max(BOM_VIEW_MIN_SIZE.width, Math.min(origW + (moveEv.clientX - startX), window.innerWidth - 40)),
        height: Math.max(BOM_VIEW_MIN_SIZE.height, Math.min(origH + (moveEv.clientY - startY), window.innerHeight - 40)),
      });
    };
    const onUp = () => {
      bomViewResizeRef.current = null;
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [bomViewSize]);

  const [isBomViewLoading, setIsBomViewLoading] = useState(false);

  // Dynamic formula popover lock state
  const [activeFormulaCell, setActiveFormulaCell] = useState<{ itemId: string; colName: string } | null>(null);

  // Auto-close formula popovers when clicking outside
  useEffect(() => {
    if (!activeFormulaCell) return;

    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.group\\/cell')) {
        setActiveFormulaCell(null);
      }
    };

    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [activeFormulaCell]);

  // Delete Confirmation Dialog State
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteConfirmCallback, setDeleteConfirmCallback] = useState<(action: "archive" | "trash") => void>(() => () => { });
  const [deleteConfirmTitle, setDeleteConfirmTitle] = useState("");
  const [deleteConfirmItem, setDeleteConfirmItem] = useState("");

  const openDeleteConfirm = (title: string, itemName: string, onConfirm: (action: "archive" | "trash") => void) => {
    setDeleteConfirmTitle(title);
    setDeleteConfirmItem(itemName);
    setDeleteConfirmCallback(() => (action: "archive" | "trash") => onConfirm(action));
    setDeleteConfirmOpen(true);
  };
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("");

  const [customColumns, setCustomColumns] = useState<{ [id: string]: any[] }>({});
  const [customColumnValues, setCustomColumnValues] = useState<{ [id: string]: { [rowIdx: number]: { [col: string]: string } } }>({});
  const [selectedProductIds, setSelectedProductIds] = useState<Set<string>>(new Set());
  const [productDescriptions, setProductDescriptions] = useState<{ [id: string]: string }>({});
  const [projectStatusFilter, setProjectStatusFilter] = useState<string>("all");
  const [projectSearchTerm, setProjectSearchTerm] = useState("");

  // --- UI-only state for the redesigned "Project Filters" dropdown (no filter logic here) ---
  const [isStatusFilterOpen, setIsStatusFilterOpen] = useState(false);
  const [statusFilterSearch, setStatusFilterSearch] = useState("");
  const statusFilterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isStatusFilterOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (statusFilterRef.current && !statusFilterRef.current.contains(e.target as Node)) {
        setIsStatusFilterOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsStatusFilterOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isStatusFilterOpen]);

  useEffect(() => {
    if (!isStatusFilterOpen) setStatusFilterSearch("");
  }, [isStatusFilterOpen]);
  // --- end UI-only state ---

  // --- UI-only state for the redesigned "Table Actions" dropdown (no business logic here) ---
  const [isTableActionsOpen, setIsTableActionsOpen] = useState(false);
  const [tableActionsSearch, setTableActionsSearch] = useState("");
  const [activeTableActionIndex, setActiveTableActionIndex] = useState(0);
  const tableActionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isTableActionsOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (tableActionsRef.current && !tableActionsRef.current.contains(e.target as Node)) {
        setIsTableActionsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isTableActionsOpen]);

  useEffect(() => {
    if (!isTableActionsOpen) {
      setTableActionsSearch("");
      setActiveTableActionIndex(0);
    }
  }, [isTableActionsOpen]);
  // --- end UI-only state ---


  const filteredProjects = React.useMemo(() => {
    return projects.filter((p) => {
      // Filter by search term
      if (projectSearchTerm && !fuzzySearch(projectSearchTerm, [p.name, p.client])) return false;

      // Filter by status
      if (projectStatusFilter === "all") return true;
      return p.project_status === projectStatusFilter;
    });
  }, [projects, projectStatusFilter, projectSearchTerm]);
  const [boqSearchTerm, setBoqSearchTerm] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  // "New Items" filter (Table Actions): when on, only rows newly synced from the BOM are listed.
  const [showNewItemsOnly, setShowNewItemsOnly] = useState(false);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const [historyModalVersionId, setHistoryModalVersionId] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [categoryOrder, setCategoryOrder] = useState<string[]>([]);
  const latestCategoryOrderRef = useRef(categoryOrder);
  useEffect(() => {
    latestCategoryOrderRef.current = categoryOrder;
  }, [categoryOrder]);

  const activeVersionId = selectedBoqVersionId || selectedBomVersionId;
  const activeVersion = [...bomVersions, ...boqVersions].find(v => v.id === activeVersionId);

  // ── NEW FEATURE: Price Update alert ─────────────────────────────────────
  // Materials get added to a BOQ with whatever rate they had at that time
  // (a snapshot). If someone later updates that material's rate in the
  // master catalog, this BOQ has no way of knowing — the old rate just sits
  // there looking current. This checks every material line in the active
  // version against the master catalog's current rate, and surfaces any
  // mismatches via a blinking button next to the search bar.
  const [priceChanges, setPriceChanges] = useState<Array<{ itemId: string; itemName: string; materialId: string; materialName: string; oldRate: number; newRate: number }>>([]);
  const [isPriceChangesDialogOpen, setIsPriceChangesDialogOpen] = useState(false);
  const [isCheckingPriceChanges, setIsCheckingPriceChanges] = useState(false);

  const checkPriceChanges = React.useCallback(async () => {
    if (!activeVersionId) { setPriceChanges([]); return; }
    setIsCheckingPriceChanges(true);
    try {
      const resp = await apiFetch(`/api/boq-versions/${activeVersionId}/price-changes`);
      if (resp.ok) {
        const data = await resp.json();
        setPriceChanges(Array.isArray(data.changes) ? data.changes : []);
      }
    } catch (e) {
      console.error("Failed to check for material price changes:", e);
    } finally {
      setIsCheckingPriceChanges(false);
    }
  }, [activeVersionId]);

  useEffect(() => {
    checkPriceChanges();
    // Re-check periodically while this BOQ is open, in case a material's
    // rate is updated elsewhere while the user is sitting on this page.
    const interval = setInterval(checkPriceChanges, 60000);
    return () => clearInterval(interval);
  }, [checkPriceChanges]);

  // NEW: Price Update audit trail — every Update/Ignore decision made from
  // this dialog, who made it, and whether Manage Product/BOQ/BOM were synced.
  const [priceUpdateAudit, setPriceUpdateAudit] = useState<any[]>([]);
  const [isLoadingPriceAudit, setIsLoadingPriceAudit] = useState(false);
  const [priceDialogTab, setPriceDialogTab] = useState<"pending" | "history">("pending");

  const loadPriceUpdateAudit = React.useCallback(async () => {
    if (!activeVersionId) return;
    setIsLoadingPriceAudit(true);
    try {
      const resp = await apiFetch(`/api/boq-versions/${activeVersionId}/price-changes/audit`);
      if (resp.ok) {
        const data = await resp.json();
        setPriceUpdateAudit(Array.isArray(data.audit) ? data.audit : []);
      }
    } catch (e) {
      console.error("Failed to load price update audit trail:", e);
    } finally {
      setIsLoadingPriceAudit(false);
    }
  }, [activeVersionId]);

  const filteredBoqItems = React.useMemo(() => {
    // Use SAME category resolution as Generate BOM: category_name first, then category
    const getItemCategory = (item: BOMItem): string => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      return (td.category_name || td.category || (item as any).category || "General").trim();
    };

    const filtered = boqItems.filter(item => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      const itemCat = getItemCategory(item);

      // Filter by search term
      if (boqSearchTerm) {
        const name = td.product_name || item.estimator || "";
        const desc = td.finalize_description || td.subcategory || "";
        if (!fuzzySearch(boqSearchTerm, [name, desc, itemCat])) return false;
      }

      // Filter by category
      if (categoryFilter !== "all") {
        if (itemCat !== categoryFilter) return false;
      }

      // Filter: only items newly synced from the BOM (same flag that highlights the row)
      if (showNewItemsOnly && !td.synced_from_bom_at) return false;

      return true;
    });

    // Sort items to match the current visual category order (only when showing all)
    if (categoryOrder.length > 0 && categoryFilter === "all" && !boqSearchTerm) {
      filtered.sort((a, b) => {
        const catA = getItemCategory(a);
        const catB = getItemCategory(b);
        const idxA = categoryOrder.indexOf(catA);
        const idxB = categoryOrder.indexOf(catB);
        const orderA = idxA === -1 ? categoryOrder.length : idxA;
        const orderB = idxB === -1 ? categoryOrder.length : idxB;
        return orderA - orderB;
      });
    }

    return filtered;
  }, [boqItems, boqSearchTerm, categoryFilter, categoryOrder, showNewItemsOnly]);

  // How many rows are newly synced from the BOM (drives the New Items action)
  const newItemsCount = React.useMemo(() => boqItems.filter(item => {
    let td: any = item.table_data || {};
    if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
    return !!td.synced_from_bom_at;
  }).length, [boqItems]);

  // BOM View (compact panel) items, re-sorted to follow the exact same
  // category order as the main Finalize BOQ table (categoryOrder) — the
  // linked BOM version's items come back from the server in their own saved
  // sequence, which doesn't necessarily match the category order the user
  // has arranged here. Items are grouped by category in that order; the
  // relative sequence of items within a category is left exactly as the
  // server returned it (stable sort).
  const sortedBomViewItems = React.useMemo(() => {
    const getItemCategory = (rawItem: any): string => {
      let td = rawItem.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      return (td.category_name || td.category || "").trim();
    };

    if (categoryOrder.length === 0) return bomViewItems;

    return [...bomViewItems]
      .map((item, i) => ({ item, i }))
      .sort((a, b) => {
        const idxA = categoryOrder.indexOf(getItemCategory(a.item));
        const idxB = categoryOrder.indexOf(getItemCategory(b.item));
        const orderA = idxA === -1 ? categoryOrder.length : idxA;
        const orderB = idxB === -1 ? categoryOrder.length : idxB;
        if (orderA !== orderB) return orderA - orderB;
        return a.i - b.i; // stable: preserve original relative order within a category
      })
      .map(({ item }) => item);
  }, [bomViewItems, categoryOrder]);

  const totalPages = Math.ceil(filteredBoqItems.length / pageSize);
  const paginatedBoqItems = React.useMemo(() => {
    return filteredBoqItems.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  }, [filteredBoqItems, currentPage, pageSize]);

  // Reset to page 1 when filter changes
  useEffect(() => {
    setCurrentPage(1);
  }, [boqSearchTerm, categoryFilter, showNewItemsOnly]);

  const availableCategories = React.useMemo(() => {
    // Read category_order from active BOQ version first, then fallback to BOM version
    const activeVer = boqVersions.find(v => v.id === activeVersionId);
    let savedOrder: string[] = [];

    const parseCategoryOrder = (raw: any): string[] => {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string') {
        try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) return parsed; } catch { }
      }
      return [];
    };

    if (activeVer) {
      savedOrder = parseCategoryOrder((activeVer as any)?.category_order);
    }
    if (savedOrder.length === 0) {
      const bomVersion = bomVersions.find(v => v.id === selectedBomVersionId);
      savedOrder = parseCategoryOrder((bomVersion as any)?.category_order);
    }

    // Use SAME category resolution as Generate BOM: category_name first, then category
    const getItemCategory = (item: BOMItem): string => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      return (td.category_name || td.category || (item as any).category || "General").trim();
    };

    const cats = new Set<string>();
    boqItems.forEach(item => {
      const cat = getItemCategory(item);
      if (cat) cats.add(cat);
    });

    const allCatsArr = Array.from(cats);

    // If we have a saved order, show those categories in that order, and fold in
    // any brand-new category using the same default rule (new Demolishing categories
    // pinned to the very front, new Cleaning categories pinned to the very back) —
    // this keeps applying every time a new category shows up, not just the first time.
    if (savedOrder.length > 0) {
      return mergeCategoryOrder(savedOrder, allCatsArr);
    }

    // No saved order yet — apply the default rule: Demolishing first, Cleaning last,
    // everything else alphabetical in between. Users can still drag/reorder from here,
    // and once they do, that order is saved and always takes priority over this default.
    return sortCategoriesDefault(allCatsArr);
  }, [boqItems, bomVersions, boqVersions, selectedBomVersionId, activeVersionId]);



  const [savingLayoutId, setSavingLayoutId] = useState<string | null>(null);


  const [showColumnTotals, setShowColumnTotals] = useState(true);
  const [hideSystemTotalFooter, setHideSystemTotalFooter] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [productQuantities, setProductQuantities] = useState<{ [id: string]: string }>({});
  const [productUnits, setProductUnits] = useState<{ [id: string]: string }>({});

  // Convert to LS, in Finalize BOQ, must not keep recalculating the Rate
  // and Grand Total off whatever targetRequiredQty this row happens to
  // carry. So the very first time an item is seen as LS (however that
  // happened — typed "ls" into Unit here, arrived already LS from a BOM
  // sync, or every line's unit is "LS") we snapshot whatever Rate/Grand
  // Total it is showing right then into ls_frozen_total, and every LS
  // calculation below reads that frozen value from then on instead of
  // recomputing it. This only ever writes the snapshot once per item
  // (guarded by ls_frozen_total being undefined), so it never overwrites
  // a value that was already frozen.
  useEffect(() => {
    boqItems.forEach((boqItem) => {
      let tableData: any = boqItem.table_data || {};
      if (typeof tableData === "string") { try { tableData = JSON.parse(tableData); } catch { tableData = {}; } }
      const isLS = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls' || isAllLinesLS(tableData);
      if (!isLS || tableData.ls_frozen_total !== undefined) return;
      const naturalTotal = computeLsAwareItemTotal(tableData);
      const updatedTd = { ...tableData, ls_frozen_total: naturalTotal, ls_frozen_rate: naturalTotal };
      apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) })
        .then((resp) => {
          if (resp.ok) setBoqItems((prev) => prev.map((i) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i));
        })
        .catch((err) => console.error("Failed to freeze LS total", err));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boqItems, productUnits]);
  const [overrideRates, setOverrideRates] = useState<{ [id: string]: string }>({});
  const [overrideTypes, setOverrideTypes] = useState<{ [id: string]: "value" | "percentage" }>({});
  const [globalOverrideType, setGlobalOverrideType] = useState<"value" | "percentage">("value");
  const [globalOverrideValue, setGlobalOverrideValue] = useState<string>("");
  const [grandTotalColumn, setGrandTotalColumn] = useState<string>("Total Value (₹)");
  const [termsAndConditions, setTermsAndConditions] = useState<string>("");

  const [globalColSettings, setGlobalColSettings] = useState<{ [colName: string]: any }>({});
  // Tracks which {itemId -> colName} values were filled from Rate History
  const [historyUsedFields, setHistoryUsedFields] = useState<{ [itemId: string]: { [colName: string]: boolean } }>({});
  const [roundOff, setRoundOff] = useState<boolean>(false);
  // Optional discount (applied on top of the grand total; persisted per BOQ version)
  const [discountType, setDiscountType] = useState<"percent" | "fixed">("percent");
  const [discountInput, setDiscountInput] = useState<string>("");
  const discountHydratedForRef = useRef<string | null>(null);
  useEffect(() => {
    // new/other version selected: clear until that version's saved discount is restored
    discountHydratedForRef.current = null;
    setDiscountType("percent");
    setDiscountInput("");
  }, [selectedBoqVersionId, selectedBomVersionId]);
  const [isColumnManagerOpen, setIsColumnManagerOpen] = useState(false);
  const [isAnalysisDialogOpen, setIsAnalysisDialogOpen] = useState(false);
  const [isCompareModalOpen, setIsCompareModalOpen] = useState(false);
  const [isHistoryDialogOpen, setIsHistoryDialogOpen] = useState(false);
  const [historyTargetVersionId, setHistoryTargetVersionId] = useState<string>("");

  const historyAvailableVersions = React.useMemo(() => {
    if (!activeVersion) return [];
    const list = activeVersion.type === "bom" ? bomVersions : boqVersions;
    return list
      .filter(v => v.id !== activeVersionId && !v.is_disabled && v.status === "approved")
      .sort((a, b) => b.version_number - a.version_number);
  }, [activeVersion, activeVersionId, bomVersions, boqVersions]);

  const handleHideSelectedRows = async (hide: boolean) => {
    if (selectedProductIds.size === 0) return;
    try {
      const ids = Array.from(selectedProductIds);
      await Promise.all(ids.map(id => {
        const item = boqItems.find(i => i.id === id);
        let td = item?.table_data || {};
        if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
        const updatedTd = { ...td, finalize_hide_row: hide };
        return apiFetch(`/api/boq-items/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ table_data: updatedTd }),
        });
      }));
      loadBoqItemsAndEdits(activeVersionId);
      setSelectedProductIds(new Set());
      toast({ title: hide ? "Rows Hidden" : "Rows Restored", description: `${ids.length} row(s) updated.` });
    } catch (e) {
      toast({ title: "Error", description: "Failed to update row visibility", variant: "destructive" });
    }
  };

  const handleLabourOnlyBulk = async () => {
    if (selectedProductIds.size === 0) {
      toast({ title: "No items selected", description: "Please select items first.", variant: "destructive" });
      return;
    }

    const selectedItems = boqItems.filter(i => selectedProductIds.has(i.id));

    // Helper to find column name flexibly
    const findCol = (cols: any[], terms: string[], exclude: string[] = ["amount", "total"]) => {
      return cols.find(c => {
        const n = c.name.toLowerCase();
        return terms.every(t => n.includes(t.toLowerCase())) && !exclude.some(e => n.includes(e));
      });
    };

    const itemsToUpdate = selectedItems.filter(item => {
      const cols = customColumns[item.id] || [];
      const supplyCol = findCol(cols, ["supply", "rate"]);
      const labourCol = findCol(cols, ["labour", "rate"]) || findCol(cols, ["install", "rate"]) || findCol(cols, ["service", "rate"]);
      return supplyCol && labourCol;
    });

    if (itemsToUpdate.length === 0) {
      toast({
        title: "No matching items",
        description: "Selected items must have both 'Supply Rate' and 'Labour/Install/Service Rate' columns.",
        variant: "destructive"
      });
      return;
    }

    toast({ title: "Applying Labour Only", description: `Updating ${itemsToUpdate.length} item(s)...` });

    try {
      const updates = itemsToUpdate.map(async (item) => {
        const cols = customColumns[item.id] || [];
        const nextVals = { ...(customColumnValues[item.id] || {}) };
        const rowVals = { ...(nextVals[0] || {}) };

        const supplyCol = findCol(cols, ["supply", "rate"]);
        const labourCol = findCol(cols, ["labour", "rate"]) || findCol(cols, ["install", "rate"]) || findCol(cols, ["service", "rate"]);

        if (supplyCol && labourCol) {
          // Update column configurations (percentage values)
          const nextCols = cols.map(c => {
            if (c.name === supplyCol.name) return { ...c, percentageValue: 0 };
            if (c.name === labourCol.name) return { ...c, percentageValue: 100 };
            return c;
          });

          // Update pre-calculated values
          rowVals[supplyCol.name] = "0";
          rowVals[labourCol.name] = "100";
          nextVals[0] = rowVals;

          // Update local state optimistically
          setCustomColumns(prev => ({ ...prev, [item.id]: nextCols }));
          setCustomColumnValues(prev => ({ ...prev, [item.id]: nextVals }));

          // Persist to DB
          return saveItemLayout(item.id, nextCols, nextVals);
        }
      });

      await Promise.all(updates);
      setSelectedProductIds(new Set());
      toast({ title: "Success", description: `Labour Only applied to ${itemsToUpdate.length} items.` });
      loadBoqItemsAndEdits(selectedBoqVersionId || selectedBomVersionId);
    } catch (e) {
      console.error("Labour Only bulk update failed:", e);
      toast({ title: "Error", description: "Failed to apply bulk action.", variant: "destructive" });
    }
  };

  const handleSupplyOnlyBulk = async () => {
    if (selectedProductIds.size === 0) {
      toast({ title: "No items selected", description: "Please select items first.", variant: "destructive" });
      return;
    }

    const selectedItems = boqItems.filter(i => selectedProductIds.has(i.id));

    // Helper to find column name flexibly
    const findCol = (cols: any[], terms: string[], exclude: string[] = ["amount", "total"]) => {
      return cols.find(c => {
        const n = c.name.toLowerCase();
        return terms.every(t => n.includes(t.toLowerCase())) && !exclude.some(e => n.includes(e));
      });
    };

    const itemsToUpdate = selectedItems.filter(item => {
      const cols = customColumns[item.id] || [];
      const supplyCol = findCol(cols, ["supply", "rate"]);
      const labourCol = findCol(cols, ["labour", "rate"]) || findCol(cols, ["install", "rate"]) || findCol(cols, ["service", "rate"]);
      return supplyCol && labourCol;
    });

    if (itemsToUpdate.length === 0) {
      toast({
        title: "No matching items",
        description: "Selected items must have both 'Supply Rate' and 'Labour/Install/Service Rate' columns.",
        variant: "destructive"
      });
      return;
    }

    toast({ title: "Applying Supply Only", description: `Updating ${itemsToUpdate.length} item(s)...` });

    try {
      const updates = itemsToUpdate.map(async (item) => {
        const cols = customColumns[item.id] || [];
        const nextVals = { ...(customColumnValues[item.id] || {}) };
        const rowVals = { ...(nextVals[0] || {}) };

        const supplyCol = findCol(cols, ["supply", "rate"]);
        const labourCol = findCol(cols, ["labour", "rate"]) || findCol(cols, ["install", "rate"]) || findCol(cols, ["service", "rate"]);

        if (supplyCol && labourCol) {
          // Update column configurations (percentage values) — opposite of Labour Only
          const nextCols = cols.map(c => {
            if (c.name === supplyCol.name) return { ...c, percentageValue: 100 };
            if (c.name === labourCol.name) return { ...c, percentageValue: 0 };
            return c;
          });

          // Update pre-calculated values
          rowVals[supplyCol.name] = "100";
          rowVals[labourCol.name] = "0";
          nextVals[0] = rowVals;

          // Update local state optimistically
          setCustomColumns(prev => ({ ...prev, [item.id]: nextCols }));
          setCustomColumnValues(prev => ({ ...prev, [item.id]: nextVals }));

          // Persist to DB
          return saveItemLayout(item.id, nextCols, nextVals);
        }
      });

      await Promise.all(updates);
      setSelectedProductIds(new Set());
      toast({ title: "Success", description: `Supply Only applied to ${itemsToUpdate.length} items.` });
      loadBoqItemsAndEdits(selectedBoqVersionId || selectedBomVersionId);
    } catch (e) {
      console.error("Supply Only bulk update failed:", e);
      toast({ title: "Error", description: "Failed to apply bulk action.", variant: "destructive" });
    }
  };



  // BOM versions: Finalize BOQ should only ever receive the ONE BOM version that
  // has been explicitly "Marked as Final" in Generate BOM. Approved (but not
  // Final) versions, and draft versions, must never appear here — this is what
  // enforces the controlled Generate BOM -> Finalize BOQ promotion workflow.
  //
  // Fallback: if this project has no version marked Final yet (e.g. an older
  // project created before this workflow existed), fall back to the previous
  // behavior of listing approved/submitted/pending/edit-requested versions so
  // existing projects keep working exactly as before until someone marks a
  // version Final for the first time.
  const filteredBomVersions = React.useMemo(() => {
    const finalOnly = bomVersions.filter(v => !v.is_disabled && v.is_last_final);
    if (finalOnly.length > 0) return finalOnly;

    return bomVersions.filter(v =>
      !v.is_disabled && (
        v.status === "approved" ||
        v.status === "submitted" ||
        v.status === "pending_approval" ||
        v.status === "edit_requested"
      )
    );
  }, [bomVersions]);

  // BOQ versions: show draft and approved so users can work on them
  const filteredBoqVersions = React.useMemo(() => {
    return boqVersions.filter(v =>
      v.status === "draft" ||
      v.status === "approved" ||
      v.status === "submitted" ||
      v.status === "pending_approval" ||
      v.status === "rejected" ||
      v.status === "edit_requested"
    );
  }, [boqVersions]);

  // The BOM version the currently selected BOQ version was created from
  // (via source_version_id) — used for both the "BOM: V.." indicator and
  // the "BOM View" floating panel, so both always point at the same,
  // actual linked BOM version.
  const linkedBomVersion = React.useMemo(() => {
    const currentBoqV = filteredBoqVersions.find(v => v.id === selectedBoqVersionId);
    return currentBoqV?.source_version_id
      ? bomVersions.find(bv => bv.id === currentBoqV.source_version_id) || null
      : null;
  }, [filteredBoqVersions, selectedBoqVersionId, bomVersions]);

  // Loads the linked BOM version's items fresh from the server (never from
  // any in-memory/editing state of the currently open version) so the BOM
  // View always reflects exactly what is saved on that BOM version.
  const handleOpenBomView = async () => {
    if (!linkedBomVersion) {
      toast({ title: "No Linked BOM Version", description: "This BOQ version wasn't created from a BOM version.", variant: "destructive" });
      return;
    }
    setBomViewPos({ x: 0, y: 0 }); // always reopen anchored to the corner, ignore any earlier drag
    setBomViewSize(BOM_VIEW_DEFAULT_SIZE); // always reopen at default size, ignore any earlier resize
    setIsBomViewOpen(true);
    setIsBomViewLoading(true);
    try {
      const resp = await apiFetch(`/api/boq-items/version/${encodeURIComponent(linkedBomVersion.id)}`);
      if (!resp.ok) throw new Error("Failed to load BOM items");
      const data = await resp.json();
      setBomViewItems(data.items || []);
    } catch (e) {
      console.error("Failed to load BOM View items:", e);
      toast({ title: "Error", description: "Failed to load BOM items", variant: "destructive" });
      setBomViewItems([]);
    } finally {
      setIsBomViewLoading(false);
    }
  };

  // ── Finalize BOQ -> Price Updates -> Update/Ignore ─────────────────────
  // Centralized action: "update" syncs a material's current catalog rate
  // into Manage Product, this BOQ item, and its linked BOM item in one call
  // (never touching Manage Materials); "ignore" just records the decision.
  const [isResolvingPriceChange, setIsResolvingPriceChange] = useState(false);

  const resolvePriceChanges = React.useCallback(async (
    changes: Array<{ itemId: string; materialId: string }>,
    action: "update" | "ignore"
  ) => {
    if (!activeVersionId || changes.length === 0) return;
    setIsResolvingPriceChange(true);
    try {
      const resp = await apiFetch(`/api/boq-versions/${activeVersionId}/price-changes/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, changes }),
      });
      if (resp.ok) {
        toast({
          title: action === "update" ? "Rate(s) Updated" : "Change(s) Ignored",
          description: action === "update"
            ? `${changes.length} material rate${changes.length > 1 ? "s" : ""} synced across Manage Product, BOQ, and BOM.`
            : `${changes.length} price change${changes.length > 1 ? "s" : ""} marked as ignored.`,
        });
        // Refresh the BOQ table in place (lighter than a full version reload).
        try {
          const itemsResp = await apiFetch(`/api/boq-items/version/${encodeURIComponent(activeVersionId)}`);
          if (itemsResp.ok) {
            const data = await itemsResp.json();
            setBoqItems(data.items || []);
          }
        } catch (e) {
          console.error("Failed to refresh BOQ items after price update:", e);
        }
        // Refresh the BOM View panel too, if it's open on the linked version.
        if (isBomViewOpen && linkedBomVersion) {
          try {
            const bomResp = await apiFetch(`/api/boq-items/version/${encodeURIComponent(linkedBomVersion.id)}`);
            if (bomResp.ok) {
              const bomData = await bomResp.json();
              setBomViewItems(bomData.items || []);
            }
          } catch (e) {
            console.error("Failed to refresh BOM View after price update:", e);
          }
        }
        await checkPriceChanges();
        // Keep the history dialog fresh if it's already open/was opened before.
        loadPriceUpdateAudit();
      } else {
        toast({ title: "Error", description: "Failed to process the price change(s).", variant: "destructive" });
      }
    } catch (e) {
      console.error("Failed to resolve price change(s):", e);
      toast({ title: "Error", description: "Failed to process the price change(s).", variant: "destructive" });
    } finally {
      setIsResolvingPriceChange(false);
    }
  }, [activeVersionId, isBomViewOpen, linkedBomVersion, checkPriceChanges, loadPriceUpdateAudit, toast]);

  const snapshot = (activeVersion as any)?.last_template_snapshot;
  const getIsModified = (itemId: string, field: string, currentValue: any) => {
    if (!snapshot || !snapshot.itemData) return false;
    const originalItem = snapshot.itemData[itemId];
    if (!originalItem) return false;

    if (field === "columns") {
      const colName = currentValue;
      const originalCol = snapshot.columns.find((c: any) => c.name === colName);
      if (!originalCol) return true; // NEW Column!

      const itemCols = customColumns[itemId] || [];
      const currentCol = itemCols.find(c => c.name === colName);
      if (!currentCol) return false;
      return (
        currentCol.baseSource !== originalCol.baseSource ||
        currentCol.operator !== originalCol.operator ||
        String(currentCol.percentageValue) !== String(originalCol.percentageValue) ||
        currentCol.multiplierSource !== originalCol.multiplierSource ||
        currentCol.isTotal !== originalCol.isTotal
      );
    }

    const originalVal = String(originalItem[field] ?? "");
    const curVal = String(currentValue ?? "");
    return curVal !== originalVal;
  };

  const [isExportDialogOpen, setIsExportDialogOpen] = useState(false);
  const [selectedExportCols, setSelectedExportCols] = useState<string[]>(() => {
    try { const saved = localStorage.getItem('finalize_excel_export_cols'); return saved ? JSON.parse(saved) : []; } catch { return []; }
  });
  const [isPdfExportDialogOpen, setIsPdfExportDialogOpen] = useState(false);
  const [selectedPdfExportCols, setSelectedPdfExportCols] = useState<string[]>(() => {
    try { const saved = localStorage.getItem('finalize_pdf_export_cols'); return saved ? JSON.parse(saved) : []; } catch { return []; }
  });
  const [hiddenPredefinedCols, setHiddenPredefinedCols] = useState<Record<string, boolean>>({});
  const [includeGrandTotal, setIncludeGrandTotal] = useState<boolean>(true);
  const [includeDiscountInExport, setIncludeDiscountInExport] = useState<boolean>(true);
  // checked by default every time a download dialog is opened; user can untick per download
  useEffect(() => {
    if (isExportDialogOpen || isPdfExportDialogOpen) setIncludeDiscountInExport(true);
  }, [isExportDialogOpen, isPdfExportDialogOpen]);
  const [includePdfCompanyAddress, setIncludePdfCompanyAddress] = useState<boolean>(() => {
    try { const saved = localStorage.getItem('finalize_pdf_include_address'); return saved !== null ? saved === 'true' : true; } catch { return true; }
  });



  const handleToggleColumnTotalVisibility = async (colName: string, hide: boolean) => {
    const updates = boqItems.map(item => {
      const nextCols = (customColumns[item.id] || []).map(c =>
        c.name === colName ? { ...c, hideTotal: hide } : c
      );
      setCustomColumns(prev => ({ ...prev, [item.id]: nextCols }));
      return saveItemLayout(item.id, nextCols);
    });
    await Promise.all(updates);
    toast({ title: hide ? "Total Hidden" : "Total Shown", description: `Column total for "${colName}" updated.` });
  };

  const handleSetGrandTotalColumn = async (colName: string) => {
    setGrandTotalColumn(colName);
    // Persist to all items in version
    const updates = boqItems.map(item => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      const updatedTd = { ...td, finalize_grand_total_column: colName };
      return apiFetch(`/api/boq-items/${item.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ table_data: updatedTd }),
      });
    });
    await Promise.all(updates);
    toast({ title: "Grand Total Updated", description: `Source changed to "${colName}"` });
  };

  const handleUpdateTermsAndConditions = async (val: string) => {
    setTermsAndConditions(val);
    try {
      await apiFetch("/api/global-settings/terms_and_conditions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: val }),
      });
    } catch (err) {
      console.error("Failed to update terms and conditions:", err);
    }
  };

  const handleHideColumn = async (colName: string, hide: boolean) => {
    const mapping: Record<string, string> = {
      "S.No": "sno",
      "Product / Material": "product",
      "Description / Location": "description",
      "HSN": "hsn",
      "SAC": "sac",
      "Rate": "rate",
      "Unit": "unit",
      "Qty": "qty",
      "System Total (J)": "system_total",
      "Rate (K)": "override_rate",
      "Total (L)": "override_total"
    };

    if (mapping[colName]) {
      const nextHidden = { ...hiddenPredefinedCols, [mapping[colName]]: hide };
      setHiddenPredefinedCols(nextHidden);

      const updates = boqItems.map(item => saveItemLayout(item.id, undefined, undefined, undefined, undefined, undefined, undefined, nextHidden));
      await Promise.all(updates);

      toast({ title: hide ? "Column Hidden" : "Column Restored", description: `Column "${colName}" visibility updated.` });
      return;
    }

    const nextColsMap: any = {};
    const updates = boqItems.map(item => {
      const nextCols = (customColumns[item.id] || []).map(c =>
        c.name === colName ? { ...c, hideColumn: hide } : c
      );
      nextColsMap[item.id] = nextCols;
      return saveItemLayout(item.id, nextCols);
    });
    setCustomColumns(prev => ({ ...prev, ...nextColsMap }));
    await Promise.all(updates);
    toast({ title: hide ? "Column Hidden" : "Column Restored", description: `Column "${colName}" visibility updated.` });
  };

  const handleSetSystemTotalVisibility = async (visible: boolean) => {
    setHideSystemTotalFooter(!visible);
    // Persist this flag to all items in current version
    const updates = boqItems.map(item => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      const updatedTd = { ...td, finalize_hide_system_total: !visible };
      return apiFetch(`/api/boq-items/${item.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ table_data: updatedTd }),
      });
    });
    await Promise.all(updates);
    toast({
      title: visible ? "System Total Restored" : "System Total Hidden",
      description: visible ? "Reference value is now visible." : "Reference value removed from footer."
    });
  };

  const allCols = React.useMemo(() => {
    const cols: { name: string, isTotal: boolean, isPercentage?: boolean, percentageValue?: number, baseValue?: number, baseSource?: string, multiplierSource?: string, operator?: string, hideTotal?: boolean, hideColumn?: boolean }[] = [];
    boqItems.forEach(item => {
      (customColumns[item.id] || []).forEach(col => {
        const c = { ...col, isPercentage: col.isPercentage ?? (col.baseSource && col.baseSource !== "manual") };
        if (!cols.find(cc => cc.name === c.name)) cols.push(c);
      });
    });
    return cols;
  }, [boqItems, customColumns]);

  const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
    try {
      const saved = localStorage.getItem("boq_finalize_col_widths");
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error("Failed to load column widths", e);
    }
    return DEFAULT_COL_WIDTHS;
  });

  const gripWidth = colWidths['grip'] ?? 40;
  const snoWidth = !hiddenPredefinedCols?.sno ? (colWidths['sno'] ?? 48) : 0;
  const productWidth = colWidths['product'] ?? 256;

  // Excel-style column resizing stylesheet generator
  useEffect(() => {
    let styleEl = document.getElementById("boq-col-widths-style") as HTMLStyleElement;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "boq-col-widths-style";
      document.head.appendChild(styleEl);
    }

    // Default predefined column width CSS
    let cssRules = Object.entries(colWidths)
      .map(([key, width]) => {
        const escaped = key.replace(/[^a-zA-Z0-9_-]/g, "_");
        return `
          .col-${escaped} {
            width: ${width}px !important;
            min-width: ${width}px !important;
            max-width: ${width}px !important;
            overflow: hidden !important;
          }
          .col-${escaped} input, .col-${escaped} textarea, .col-${escaped} div {
            max-width: 100% !important;
          }
        `;
      });

    // Custom column width CSS (using their actual names)
    allCols.forEach((col) => {
      const colName = col.name;
      const escaped = colName.replace(/[^a-zA-Z0-9_-]/g, "_");
      const width = colWidths[colName] ?? 180;
      cssRules.push(`
        .col-${escaped} {
          width: ${width}px !important;
          min-width: ${width}px !important;
          max-width: ${width}px !important;
          overflow: hidden !important;
        }
        .col-${escaped} input, .col-${escaped} textarea, .col-${escaped} div {
          max-width: 100% !important;
        }
      `);
    });

    // Sticky position CSS
    cssRules.push(`
      .col-grip-sticky { left: 0px !important; }
      .col-sno-sticky { left: ${gripWidth}px !important; }
      .col-product-sticky { left: ${gripWidth + snoWidth}px !important; }
    `);

    styleEl.textContent = cssRules.join("\n");
  }, [colWidths, allCols, hiddenPredefinedCols?.sno, gripWidth, snoWidth]);

  const startResize = useCallback((colKey: string, mouseDownEvent: React.MouseEvent) => {
    mouseDownEvent.preventDefault();
    const startX = mouseDownEvent.clientX;

    // Find current width
    const startWidth = colWidths[colKey] ?? DEFAULT_COL_WIDTHS[colKey] ?? 180;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const newWidth = Math.max(50, Math.min(1000, startWidth + dx)); // min 50px, max 1000px

      // Update stylesheet directly in real time for 60 FPS performance
      let styleEl = document.getElementById("boq-col-widths-style") as HTMLStyleElement;
      if (styleEl) {
        const tempWidths = { ...colWidths, [colKey]: newWidth };
        const tempGripWidth = tempWidths['grip'] ?? 40;
        const tempSnoWidth = !hiddenPredefinedCols?.sno ? (tempWidths['sno'] ?? 48) : 0;

        let cssRules = Object.entries(tempWidths)
          .map(([key, width]) => {
            const escaped = key.replace(/[^a-zA-Z0-9_-]/g, "_");
            return `
              .col-${escaped} {
                width: ${width}px !important;
                min-width: ${width}px !important;
                max-width: ${width}px !important;
                overflow: hidden !important;
              }
              .col-${escaped} input, .col-${escaped} textarea, .col-${escaped} div {
                max-width: 100% !important;
              }
            `;
          });

        allCols.forEach((col) => {
          const colName = col.name;
          const escaped = colName.replace(/[^a-zA-Z0-9_-]/g, "_");
          const width = tempWidths[colName] ?? 180;
          cssRules.push(`
            .col-${escaped} {
              width: ${width}px !important;
              min-width: ${width}px !important;
              max-width: ${width}px !important;
              overflow: hidden !important;
            }
            .col-${escaped} input, .col-${escaped} textarea, .col-${escaped} div {
              max-width: 100% !important;
            }
          `);
        });

        cssRules.push(`
          .col-grip-sticky { left: 0px !important; }
          .col-sno-sticky { left: ${tempGripWidth}px !important; }
          .col-product-sticky { left: ${tempGripWidth + tempSnoWidth}px !important; }
        `);

        styleEl.textContent = cssRules.join("\n");
      }
    };

    const onMouseUp = (upEvent: MouseEvent) => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);

      const dx = upEvent.clientX - startX;
      const finalWidth = Math.max(50, Math.min(1000, startWidth + dx));

      setColWidths((prev) => {
        const next = { ...prev, [colKey]: finalWidth };
        localStorage.setItem("boq_finalize_col_widths", JSON.stringify(next));
        return next;
      });
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, [colWidths, allCols, hiddenPredefinedCols?.sno]);

  const autoFitColumn = useCallback((colKey: string) => {
    const escapedKey = colKey.replace(/[^a-zA-Z0-9_-]/g, "_");
    let maxW = 60; // Base min width

    // Measure cells in DOM
    const cells = document.querySelectorAll(`.col-${escapedKey}`);
    cells.forEach((cell) => {
      const textInput = cell.querySelector("input, textarea") as HTMLInputElement | HTMLTextAreaElement;
      let text = "";
      if (textInput) {
        text = textInput.value || textInput.placeholder || "";
      } else {
        text = cell.textContent || "";
      }

      const fontStyle = window.getComputedStyle(cell).font || "12px Inter, sans-serif";
      const measuredW = measureText(text, fontStyle) + 32; // Add padding
      if (measuredW > maxW) {
        maxW = measuredW;
      }
    });

    const minLimit = 50;
    const maxLimit = 800;
    const finalW = Math.max(minLimit, Math.min(maxLimit, Math.round(maxW)));

    setColWidths((prev) => {
      const next = { ...prev, [colKey]: finalW };
      localStorage.setItem("boq_finalize_col_widths", JSON.stringify(next));
      return next;
    });
  }, []);

  const hiddenCols = React.useMemo(() => {
    const hidden: string[] = [];
    boqItems.forEach(item => {
      (customColumns[item.id] || []).forEach(col => {
        if (col.hideColumn && !hidden.includes(col.name)) {
          hidden.push(col.name);
        }
      });
    });

    const mapping: Record<string, string> = {
      sno: "S.No",
      product: "Product / Material",
      description: "Description / Location",
      hsn: "HSN",
      sac: "SAC",
      rate: "Rate",
      unit: "Unit",
      qty: "Qty",
      system_total: "System Total (J)",
      override_rate: "Rate (K)",
      override_total: "Total (L)"
    };
    Object.entries(hiddenPredefinedCols).forEach(([id, isHidden]) => {
      if (isHidden && mapping[id] && !hidden.includes(mapping[id])) {
        hidden.push(mapping[id]);
      }
    });

    return hidden;
  }, [boqItems, customColumns, hiddenPredefinedCols]);

  const [openCombined, setOpenCombined] = useState<string[]>([]);

  const calculatedColumnTotals = React.useMemo(() => {
    let totals = allCols.map(() => 0);
    let totalValueSum = 0;
    let totalRateSum = 0;
    let totalQtySum = 0;
    let overrideTotalSum = 0;
    const itemFinalValues: Record<string, number> = {};
    const itemRowValues: Record<string, Record<string, number>> = {};

    filteredBoqItems.forEach(item => {
      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }

      const { itemRate, itemQty } = getItemMetrics(td);

      const displayQty = getEffectiveQty(td, item.id, productQuantities, productUnits, itemQty);

      const baseTotalValue = roundOff ? Math.round(itemRate * displayQty) : itemRate * displayQty;
      totalValueSum += baseTotalValue;
      totalRateSum += roundOff ? Math.round(itemRate) : itemRate;

      const overrideType = overrideTypes[item.id] ?? globalOverrideType ?? "value";
      const overrideRateRaw = parseFloat((overrideRates[item.id] ?? globalOverrideValue) || "0") || 0;
      let effectiveOverrideRate = 0;
      if (overrideType === "percentage") {
        effectiveOverrideRate = itemRate * overrideRateRaw / 100;
      } else {
        effectiveOverrideRate = overrideRateRaw;
      }
      const overrideRate = roundOff ? Math.round(effectiveOverrideRate) : effectiveOverrideRate;
      const overrideMarkupTotal = roundOff ? Math.round(overrideRate * displayQty) : overrideRate * displayQty;
      // % mode: adds markup on top of system total. ₹ mode: replaces rate entirely.
      const overrideTotalVal = overrideRateRaw !== 0
        ? (overrideType === "percentage" ? (baseTotalValue + overrideMarkupTotal) : overrideMarkupTotal)
        : baseTotalValue;
      overrideTotalSum += overrideTotalVal;

      let currentItemRunningTotal = overrideTotalVal;
      let accumulator = 0;
      const rowCalculatedValues: { [colName: string]: number } = {};

      allCols.forEach((col, idx) => {
        const itemCol = (customColumns[item.id] || []).find(c => c.name === col.name) || col;

        if (col.isTotal) {
          currentItemRunningTotal += accumulator;
          if (roundOff) currentItemRunningTotal = Math.round(currentItemRunningTotal);
          accumulator = 0;
          rowCalculatedValues[col.name] = currentItemRunningTotal;
          totals[idx] += currentItemRunningTotal;
        } else {
          let val = 0;
          const baseSource = itemCol.baseSource;
          const operator = itemCol.operator || "%";
          const multiplierSource = itemCol.multiplierSource || "manual";
          const manualMultiplier = itemCol.percentageValue || 0;

          if (baseSource && baseSource !== "manual") {
            const _ctx: SrcCtx = {
              totalVal: baseTotalValue, rate: itemRate, qty: displayQty,
              overrideRate: overrideRate,
              overrideTotal: overrideTotalVal,
              rowCalc: rowCalculatedValues, customVals: customColumnValues[item.id]?.[0] || {},
            };
            const baseVal = resolveSource(baseSource, _ctx);
            const multiplierVal = multiplierSource === "manual" ? manualMultiplier : resolveSource(multiplierSource, _ctx);
            val = applyOperator(baseVal, multiplierVal, operator);
          } else {
            // Manual entry column
            val = parseFloat(customColumnValues[item.id]?.[0]?.[col.name] || "0") || 0;
          }

          if (roundOff) val = Math.round(val);
          rowCalculatedValues[col.name] = val;
          accumulator += val;
          totals[idx] += val;
        }
      });

      let finalVal = 0;
      if (grandTotalColumn === "Total Value (₹)") finalVal = baseTotalValue;
      else if (grandTotalColumn === "Override Total") finalVal = overrideTotalVal;
      else finalVal = rowCalculatedValues[grandTotalColumn] || 0;

      itemFinalValues[item.id] = finalVal;
      itemRowValues[item.id] = rowCalculatedValues;
    });

    return { totals, totalValueSum, totalRateSum, totalQtySum, overrideTotalSum, itemFinalValues, itemRowValues };
  }, [filteredBoqItems, allCols, customColumns, customColumnValues, productQuantities, overrideRates, overrideTypes, globalOverrideType, globalOverrideValue, roundOff, grandTotalColumn]);


  const handleColumnReorder = async (newOrder: typeof allCols) => {
    // Optimistically update local state for all items
    const nextColsMap: any = {};
    boqItems.forEach(item => {
      const itemCols = customColumns[item.id] || [];
      // Keep hidden columns but align visible ones to the new order
      const hidden = itemCols.filter(c => c.hideColumn);
      const sortedVisible = newOrder
        .map(oc => itemCols.find(ic => ic.name === oc.name))
        .filter(Boolean);
      nextColsMap[item.id] = [...sortedVisible, ...hidden];
    });

    setCustomColumns(prev => ({ ...prev, ...nextColsMap }));

    try {
      const updates = boqItems.map(item => saveItemLayout(item.id, nextColsMap[item.id]));
      await Promise.all(updates);
      toast({ title: "Order Saved", description: "Column sequence updated." });
    } catch (e) {
      console.error("Column sort failed:", e);
      toast({ title: "Error", description: "Failed to save column order", variant: "destructive" });
    }
  };

  const getItemTotal = (boqItem: BOMItem) => {
    let td = boqItem.table_data || {};
    if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
    let total = 0;
    if (td.materialLines && td.targetRequiredQty !== undefined) {
      total = computeBoqLsAware(td.configBasis, td.materialLines, td.targetRequiredQty).grandTotal;
    } else {
      const items = Array.isArray(td.step11_items) ? td.step11_items : [];
      total = items.reduce((s: number, it: any) =>
        s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
    }
    return total;
  };

  const [editedFields, setEditedFields] = useState<{
    [key: string]: {
      description?: string;
      unit?: string;
      qty?: number;
      supply_rate?: number;
      install_rate?: number;
    };
  }>({});
  const editedFieldsRef = useRef(editedFields);
  useEffect(() => {
    editedFieldsRef.current = editedFields;
  }, [editedFields]);

  useEffect(() => {
    const loadProjects = async () => {
      try {
        const response = await apiFetch("/api/boq-projects", {
          headers: {},
        });
        if (response.ok) {
          const data = await response.json();
          setProjects(data.projects || []);
        }
      } catch (err) {
        console.error("Failed to load projects:", err);
      } finally {
        setLoading(false);
      }
    };

    loadProjects();
  }, []);

  useEffect(() => {
    if (selectedProjectId && !filteredProjects.some((p) => p.id === selectedProjectId)) {
      setSelectedProjectId(null);
      setSelectedBomVersionId(null);
      setSelectedBoqVersionId(null);
    }
  }, [filteredProjects, selectedProjectId]);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsFullscreen(false);
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isFullscreen]);

  const loadTemplates = React.useCallback(async () => {
    try {
      const resp = await apiFetch("/api/boq-templates");
      if (resp.ok) {
        const data = await resp.json();
        setTemplates(data.templates || []);
      }
    } catch (e) {
      console.error("Failed to load templates:", e);
    }
  }, []);

  useEffect(() => {
    const loadInitialData = async () => {
      try {
        const [, settingsResp] = await Promise.all([
          loadTemplates(),
          apiFetch("/api/global-settings")
        ]);

        if (settingsResp.ok) {
          const settings = await settingsResp.json();
          if (settings.terms_and_conditions) {
            setTermsAndConditions(settings.terms_and_conditions);
          }
        }
      } catch (err) {
        console.error("Failed to load initial data:", err);
      }
    };
    loadInitialData();
  }, [loadTemplates]);

  useEffect(() => {
    // Always clear version-specific state when project changes
    setBomVersions([]);
    setBoqVersions([]);
    setSelectedBomVersionId(null);
    setSelectedBoqVersionId(null);
    setBoqItems([]);
    setSelectedProductIds(new Set());
    setIsFullscreen(false);
    setCustomColumns({});
    setCustomColumnValues({});
    setProductDescriptions({});
    setProductQuantities({});
    setProductUnits({});
    setOverrideRates({});
    setOverrideTypes({});
    setGlobalColSettings({});

    if (!selectedProjectId) {
      return;
    }

    const loadVersions = async () => {
      try {
        const [bomResp, boqResp] = await Promise.all([
          apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=bom`),
          apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=boq`)
        ]);

        if (bomResp.ok && boqResp.ok) {
          const bomData = await bomResp.json();
          const boqData = await boqResp.json();
          const bomList = bomData.versions || [];
          const boqList = boqData.versions || [];
          setBomVersions(bomList);
          setBoqVersions(boqList);

          let approved: any = null;

          // Logic for selecting initial BOM version
          if (selectedBomVersionId && bomList.some((v: BOQVersion) => v.id === selectedBomVersionId)) {
            // keep existing
          } else if (
            pendingRestoreBomVersionIdRef.current &&
            bomList.some((v: BOQVersion) => v.id === pendingRestoreBomVersionIdRef.current)
          ) {
            // Restoring the BOM version the user had open before a page
            // refresh (id came from the URL) — treat it the same as
            // "keep existing" so it isn't overridden by the default
            // auto-select-approved-version logic below.
            setSelectedBomVersionId(pendingRestoreBomVersionIdRef.current);
            approved = bomList.find((v: BOQVersion) => v.id === pendingRestoreBomVersionIdRef.current) || null;
          } else {
            const finalBom = bomList.filter((v: BOQVersion) => v.is_last_final && !v.is_disabled);
            const selectable = finalBom.length > 0
              ? finalBom
              : bomList.filter((v: BOQVersion) => v.status === "approved" && !v.is_disabled);
            approved = selectable[0] || null;

            if (approved) {
              setSelectedBomVersionId(approved.id);
            } else {
              setSelectedBomVersionId(null);
            }
          }
          pendingRestoreBomVersionIdRef.current = null;

          // Logic for selecting initial BOQ version
          if (selectedBoqVersionId && boqList.some((v: BOQVersion) => v.id === selectedBoqVersionId)) {
            // keep existing
          } else if (
            pendingRestoreBoqVersionIdRef.current &&
            boqList.some((v: BOQVersion) => v.id === pendingRestoreBoqVersionIdRef.current)
          ) {
            // Restoring the BOQ version from the URL after a refresh.
            setSelectedBoqVersionId(pendingRestoreBoqVersionIdRef.current);
          } else {
            const selectableBoqs = boqList.filter((v: BOQVersion) => !v.is_disabled);
            // ONLY auto-select a BOQ if no approved BOM was selected above to prevent conflicting data views
            if (selectableBoqs.length > 0 && !approved) {
              setSelectedBoqVersionId(selectableBoqs[0].id);
            } else {
              setSelectedBoqVersionId(null);
            }
          }
          pendingRestoreBoqVersionIdRef.current = null;
        }
      } catch (err) {
        console.error("Failed to load versions:", err);
      }
    };

    loadVersions();
  }, [selectedProjectId]);

  const loadBoqItemsAndEdits = useCallback(async (versionId: string | null) => {
    // ... clearing states ...
    setBoqItems([]);
    setSelectedProductIds(new Set());
    // ... (rest of clears)
    setCustomColumns({});
    setCustomColumnValues({});
    setProductDescriptions({});
    setProductQuantities({});
    setProductUnits({});
    setOverrideRates({});
    setOverrideTypes({});
    setGlobalColSettings({});
    setHideSystemTotalFooter(false);
    setGrandTotalColumn("Total Value (₹)");
    setHiddenPredefinedCols({});
    setGlobalOverrideValue("");
    setGlobalOverrideType("value");

    if (!versionId) return;
    try {
      const safeParseJson = async (res: Response) => {
        const text = await res.text();
        if (!text.trim() || res.status === 204) return {};
        try { return JSON.parse(text); } catch { throw new Error(`Invalid JSON (status=${res.status})`); }
      };

      const response = await apiFetch(
        `/api/boq-items/version/${encodeURIComponent(versionId)}`,
        { headers: {} },
      );
      if (response.ok) {
        try {
          const data = await safeParseJson(response as unknown as Response);
          const items: BOMItem[] = data.items || [];
          setBoqItems(items);

          const restoredCols: { [id: string]: { name: string, isTotal: boolean, hideTotal?: boolean }[] } = {};
          const restoredVals: { [id: string]: { [rowIdx: number]: { [col: string]: string } } } = {};
          const restoredDescs: { [id: string]: string } = {};
          const restoredQtys: { [id: string]: string } = {};
          const restoredUnits: { [id: string]: string } = {};
          const restoredOverrideRates: { [id: string]: string } = {};
          const restoredOverrideTypes: { [id: string]: "value" | "percentage" } = {};
          let sysTotalHidden = false;
          let restoredGrandTotalCol = "Total Value (₹)";
          let restoredHiddenPredefined: Record<string, boolean> = {};

          for (const item of items) {
            let td = item.table_data || {};
            if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }

            if (td.finalize_hide_system_total) sysTotalHidden = true;
            if (td.finalize_grand_total_column) restoredGrandTotalCol = td.finalize_grand_total_column;
            if (td.finalize_hidden_predefined_cols) {
              restoredHiddenPredefined = { ...restoredHiddenPredefined, ...td.finalize_hidden_predefined_cols };
            }

            if (Array.isArray(td.finalize_columns) && td.finalize_columns.length > 0) {
              restoredCols[item.id] = td.finalize_columns.map((c: any) =>
                typeof c === "string" ? { name: c, isTotal: false, hideTotal: false } : c
              );
            }
            if (td.finalize_column_values && typeof td.finalize_column_values === "object") {
              restoredVals[item.id] = td.finalize_column_values;
            }
            if (typeof td.finalize_description === "string") {
              restoredDescs[item.id] = td.finalize_description;
            }
            // Seed the editable Qty cell. The BOM's `targetRequiredQty` (the
            // "Project Target" set on the Generate BOM page) is the live,
            // authoritative quantity, so it always wins here on load — this
            // is what stops a stale saved `finalize_qty` override (e.g. one
            // written incidentally while editing the Unit field) from
            // sticking around forever after the BOM qty changes. If there is
            // no BOM qty at all (item wasn't generated from a BOM), fall
            // back to whatever was previously saved/typed in Finalize BOQ.
            if (td.targetRequiredQty !== undefined && td.targetRequiredQty !== null) {
              restoredQtys[item.id] = String(td.targetRequiredQty);
            } else if (td.finalize_qty !== undefined && td.finalize_qty !== null) {
              restoredQtys[item.id] = String(td.finalize_qty);
            }
            if (td.finalize_unit !== undefined && td.finalize_unit !== null) {
              restoredUnits[item.id] = String(td.finalize_unit);
            } else if (!td.is_lump_sum && isAllLinesLS(td)) {
              // Auto-detect LS from material lines / step11_items so that
              // Finalize BOQ shows qty 1 for items where every line is LS,
              // matching what Generate BOM already displays.
              restoredUnits[item.id] = "LS";
            }
            if (td.finalize_override_rate !== undefined && td.finalize_override_rate !== null) {
              restoredOverrideRates[item.id] = String(td.finalize_override_rate);
            }
            // Restore override type - only when this item actually has its own
            // saved override data. IMPORTANT: do NOT default every item to
            // 'value' here — that used to force-set overrideTypes[item.id]
            // for every single item (including items with no override at
            // all, e.g. newly added/synced items), which made the render's
            // `overrideTypes[item.id] ?? globalOverrideType` fallback never
            // apply. That caused newly added items to always be treated as
            // "₹ value" mode instead of following the global "%" mode, so a
            // global 20% override showed up as a flat "₹20" instead of the
            // computed percentage amount. Items without their own saved
            // override type are left out of the map so they correctly fall
            // back to whatever the global override type is.
            if (td.finalize_override_type && (td.finalize_override_type === 'value' || td.finalize_override_type === 'percentage')) {
              restoredOverrideTypes[item.id] = td.finalize_override_type;
            } else if (td.finalize_override_rate !== undefined && td.finalize_override_rate !== null) {
              // Has an override rate but no explicit type saved (older data) -
              // preserve old backward-compatible default of 'value' ONLY for
              // items that actually have an override rate.
              restoredOverrideTypes[item.id] = 'value';
            }
          }

          // Apply all the restored template/column/qty/unit/override state
          // right away — it's derived purely from `items` (already fetched
          // above), so it must not wait on the products/materials catalog
          // fetch below. That fetch is only for backfilling HSN/SAC codes
          // and images; delaying the custom-column template on it made the
          // whole "applied template" appear to load slowly for no reason.
          if (Object.keys(restoredCols).length > 0) {
            setCustomColumns(restoredCols);
            const firstItemId = Object.keys(restoredCols)[0];
            if (firstItemId) {
              const initialGlobal: any = {};
              restoredCols[firstItemId].forEach((col: any) => {
                initialGlobal[col.name] = {
                  baseValue: col.baseValue,
                  percentageValue: col.percentageValue,
                  baseSource: col.baseSource,
                  operator: col.operator,
                  multiplierSource: col.multiplierSource
                };
              });
              setGlobalColSettings(initialGlobal);

              // Auto-apply this template to any items that are missing it
              const missingColItems = items.filter(it => !restoredCols[it.id]);
              if (missingColItems.length > 0) {
                const templateCols = restoredCols[firstItemId];
                const newRestoredCols = { ...restoredCols };

                missingColItems.forEach(it => {
                  newRestoredCols[it.id] = [...templateCols];

                  let td = it.table_data || {};
                  if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
                  const step11 = Array.isArray(td.step11_items) ? td.step11_items : [];

                  const defaultRowVals: any = {};
                  step11.forEach((_: any, ri: number) => {
                    defaultRowVals[ri] = {};
                  });
                  restoredVals[it.id] = defaultRowVals;

                  td.finalize_columns = templateCols;
                  td.finalize_column_values = defaultRowVals;

                  // Auto-save this configuration back to the DB immediately
                  apiFetch(`/api/boq-items/${it.id}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ table_data: td })
                  }).catch(e => console.error("Auto-apply template to new item failed", e));
                });

                setCustomColumns(newRestoredCols);
              }
            }
          }
          setCustomColumnValues(restoredVals);
          setProductDescriptions(restoredDescs);
          setProductQuantities(restoredQtys);
          setProductUnits(restoredUnits);
          setOverrideRates(restoredOverrideRates);

          if (Object.keys(restoredOverrideRates).length > 0) {
            const vals = Object.values(restoredOverrideRates).filter(v => v !== "");
            if (vals.length > 0) {
              setGlobalOverrideValue(vals[0]);
            } else {
              setGlobalOverrideValue("");
            }
          } else {
            setGlobalOverrideValue("");
          }

          setOverrideTypes(restoredOverrideTypes);
          if (Object.keys(restoredOverrideTypes).length > 0) {
            // Set global override type to match the most common one, default to 'value'
            const typeValues = Object.values(restoredOverrideTypes);
            const percentageCount = typeValues.filter(t => t === 'percentage').length;
            const valueCount = typeValues.filter(t => t === 'value').length;
            setGlobalOverrideType(percentageCount > valueCount ? 'percentage' : 'value');
          } else {
            setGlobalOverrideType("value");
          }

          setHideSystemTotalFooter(sysTotalHidden);
          setGrandTotalColumn(restoredGrandTotalCol);

          // Restore saved discount (this browser's copy first, else the one stored on the items)
          try {
            let dType: "percent" | "fixed" = "percent";
            let dVal = "";
            let found = false;
            try {
              const raw = localStorage.getItem(`boq-discount-${versionId}`);
              if (raw) { const o = JSON.parse(raw); dType = o.type === "fixed" ? "fixed" : "percent"; dVal = String(o.value ?? ""); found = true; }
            } catch { /* ignore */ }
            if (!found) {
              for (const it of items) {
                let t: any = it.table_data || {};
                if (typeof t === "string") { try { t = JSON.parse(t); } catch { t = {}; } }
                if (t.finalize_discount_value !== undefined && t.finalize_discount_value !== null) {
                  dType = t.finalize_discount_type === "fixed" ? "fixed" : "percent";
                  dVal = String(t.finalize_discount_value);
                  break;
                }
              }
            }
            setDiscountType(dType);
            setDiscountInput(dVal);
          } catch { /* ignore */ }
          discountHydratedForRef.current = versionId;
          setHiddenPredefinedCols(restoredHiddenPredefined);

          try {
            let productsById: { [id: string]: any };
            let materialsById: { [id: string]: any };
            if (catalogCacheRef.current) {
              // Reuse the catalog fetched earlier this session instead of
              // re-hitting the slow /api/products + /api/materials endpoints
              // again — this is what makes reloads after auto-sync-from-BOM
              // (and any other refreshKey-triggered reload) fast.
              ({ productsById, materialsById } = catalogCacheRef.current);
            } else {
              const [productsResp, materialsResp] = await Promise.all([
                apiFetch("/api/products"),
                apiFetch("/api/materials").catch(() => null),
              ]);
              productsById = {};
              if (productsResp.ok) {
                const productsData = await productsResp.json();
                const productsList: any[] = productsData.products || [];
                productsList.forEach((p: any) => { productsById[p.id] = p; });
              }
              materialsById = {};
              if (materialsResp && materialsResp.ok) {
                const materialsData = await materialsResp.json();
                const materialsList: any[] = materialsData.materials || [];
                materialsList.forEach((m: any) => { materialsById[m.id] = m; });
              }
              catalogCacheRef.current = { productsById, materialsById };
            }

            for (const item of items) {
              let td = item.table_data || {};
              if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
              if (td.product_id) {
                const prod = productsById[td.product_id];
                if (prod) {
                  // Update missing HSN/SAC
                  if (!td.hsn_code && !td.sac_code) {
                    if (prod.hsn_code) td.hsn_code = prod.hsn_code;
                    if (prod.sac_code) td.sac_code = prod.sac_code;
                    if (prod.tax_code_value) {
                      td.hsn_sac_code = prod.tax_code_value;
                      td.hsn_sac_type = prod.tax_code_type || null;
                    }
                  }
                  // Always try to attach image if it exists in the catalog but not in table_data
                  if (prod.image && !td.image) {
                    td.image = prod.image;
                  }
                  item.table_data = td;
                }
              } else if (td.material_id) {
                // Same auto-fill, but for items linked to a Material Template
                // instead of a catalog Product.
                const mat = materialsById[td.material_id];
                if (mat) {
                  if (!td.hsn_code && !td.sac_code) {
                    if (mat.hsn_code || mat.template_hsn_code) td.hsn_code = mat.hsn_code || mat.template_hsn_code;
                    if (mat.sac_code || mat.template_sac_code) td.sac_code = mat.sac_code || mat.template_sac_code;
                    if (mat.tax_code_value || mat.hsn_sac_code) {
                      td.hsn_sac_code = mat.tax_code_value || mat.hsn_sac_code;
                      td.hsn_sac_type = mat.tax_code_type || mat.hsn_sac_type || null;
                    }
                  }
                  if (mat.image && !td.image) {
                    td.image = mat.image;
                  }
                  item.table_data = td;
                }
              } else if (!td.image && Array.isArray(td.step11_items) && td.step11_items.length > 0) {
                // Items added via the "Select Material" picker don't carry a
                // top-level material_id — the material reference lives on
                // the first step11 line instead.
                const firstLine = td.step11_items[0];
                const lineMatId = firstLine?.material_id || firstLine?.id;
                const mat = lineMatId ? materialsById[lineMatId] : null;
                if (mat && mat.image) {
                  td.image = mat.image;
                  item.table_data = td;
                }
              }
            }
          } catch (e) {
            console.warn("Failed to backfill HSN/SAC codes in FinalizeBoq:", e);
          }

        } catch (e) {
          toast({ title: "Error", description: "Failed to parse BOM items response", variant: "destructive" });
          console.error("BOM items parse error:", e);
        }
      } else {
        const body = await response.text();
        console.error("Failed to fetch BOM items:", response.status, body);
        toast({ title: "Error", description: `Failed to load BOM items (${response.status})`, variant: "destructive" });
      }
    } catch (err) {
      console.error("Failed to load BOM items:", err);
      toast({ title: "Error", description: "Failed to load BOM items", variant: "destructive" });
    }
  }, [toast]);

  // Refresh both versions list + item data for the current selection
  const handleRefreshBomData = useCallback(async () => {
    // A manual refresh means the user wants genuinely fresh data, so drop
    // the cached products/materials catalog too (see catalogCacheRef above)
    // instead of quietly reusing whatever was fetched earlier.
    catalogCacheRef.current = null;
    if (selectedProjectId) {
      // Clear items while refreshing to show loading state
      setBoqItems([]);
      try {
        const [bomResp, boqResp] = await Promise.all([
          apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=bom`),
          apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=boq`)
        ]);
        if (bomResp.ok) {
          const bomData = await bomResp.json();
          setBomVersions(bomData.versions || []);
        }
        if (boqResp.ok) {
          const boqData = await boqResp.json();
          setBoqVersions(boqData.versions || []);
        }
      } catch (err) {
        console.error("Failed to refresh versions:", err);
      }
    }
    // Increment key to force item reload even if version ID hasn't changed
    setRefreshKey(prev => prev + 1);
    toast({ title: "Refreshed", description: "BOM data reloaded from server." });
  }, [selectedProjectId, toast]);

  // Append any items that exist in a BOM version but are missing from the
  // currently selected BOQ version — WITHOUT touching, editing, or removing
  // any item already present in the BOQ draft. Uses the BOM version picked in
  // the "BOM Version" dropdown; if none is picked, falls back to the BOM
  // version this BOQ draft was originally created from.
  const handleSyncMissingFromBom = useCallback(async () => {
    if (!selectedBoqVersionId) {
      toast({ title: "Select a BOQ Version first", variant: "destructive" });
      return;
    }
    const currentBoqVersion = boqVersions.find(v => v.id === selectedBoqVersionId);

    // Locked / submitted / approved BOQs are never synced. (The server refuses
    // too, this just avoids the round trip and gives a clear message.)
    if (isBoqVersionFrozen(currentBoqVersion)) {
      toast({
        title: "This BOQ version is locked",
        description: "Sync from BOM is disabled for locked, submitted or approved versions.",
      });
      return;
    }

    const sourceBomVersionId = selectedBomVersionId || currentBoqVersion?.source_version_id || null;

    if (!sourceBomVersionId) {
      toast({
        title: "No BOM version to sync from",
        description: "Select a BOM version in the BOM Version dropdown, then try again.",
        variant: "destructive",
      });
      return;
    }

    setIsSyncingFromBom(true);
    try {
      const resp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedBoqVersionId)}/sync-from-bom`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bom_version_id: sourceBomVersionId }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok) {
        const addedN = data.added_count || 0;
        const updatedN = data.updated_count || 0;
        const removedN = data.removed_count || 0;
        if (addedN > 0 || updatedN > 0 || removedN > 0) {
          const parts: string[] = [];
          if (addedN > 0) parts.push(`${addedN} item(s) added`);
          if (updatedN > 0) parts.push(`${updatedN} item(s) updated`);
          if (removedN > 0) parts.push(`${removedN} item(s) removed`);
          toast({
            title: "Synced from BOM",
            description: parts.join(", ") + ".",
          });
          // Reload the current BOQ version's items to reflect additions/edits/removals
          setRefreshKey(prev => prev + 1);
        } else {
          toast({
            title: "Already up to date",
            description: `No changes found in the selected BOM version. ${data.skipped_count ? `${data.skipped_count} item(s) already present.` : ""}`,
          });
        }
      } else {
        toast({ title: "Sync failed", description: data.message || "Failed to sync items from BOM", variant: "destructive" });
      }
    } catch (err) {
      console.error("Failed to sync items from BOM:", err);
      toast({ title: "Error", description: "Failed to sync items from BOM", variant: "destructive" });
    } finally {
      setIsSyncingFromBom(false);
    }
  }, [selectedBoqVersionId, selectedBomVersionId, boqVersions, toast]);

  // Auto-sync: whenever a BOQ version is (re)selected/opened, silently
  // reconciles this BOQ draft against its source BOM version — appends items
  // added to the BOM, updates qty/unit/name/category/remarks on items whose
  // BOM source changed, and archives items whose BOM source was deleted.
  // Never touches rate/override or any other BOQ-only field (see server
  // route for the exact field list). Guarded by a ref so it only runs once
  // per version per page load (not on every refreshKey bump, e.g. after
  // saving a cell edit), and skipped while a manual sync is already in flight.
  const autoSyncedVersionsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!selectedBoqVersionId) return;
    if (autoSyncedVersionsRef.current.has(selectedBoqVersionId)) return;
    const currentBoqVersion = boqVersions.find(v => v.id === selectedBoqVersionId);
    // Wait until the version record (and therefore its lock state) has loaded.
    // Previously this could fire before boqVersions was populated, i.e. before
    // we knew whether the version was locked.
    if (!currentBoqVersion) return;
    // Locked / submitted / approved: opening a BOQ must NEVER rewrite it.
    if (isBoqVersionFrozen(currentBoqVersion)) {
      autoSyncedVersionsRef.current.add(selectedBoqVersionId);
      return;
    }
    const sourceBomVersionId = selectedBomVersionId || currentBoqVersion.source_version_id || null;
    if (!sourceBomVersionId) return;
    autoSyncedVersionsRef.current.add(selectedBoqVersionId);
    handleSyncMissingFromBom();
  }, [selectedBoqVersionId, boqVersions, selectedBomVersionId, handleSyncMissingFromBom]);

  useEffect(() => {
    // The materials/items table should only ever show BOQ Version content.
    // Selecting a BOM version by itself (the "incoming" Final BOM shown for
    // reference) must not populate this table — it stays empty until the
    // user clicks "Create BOQ Version" and a BOQ version is selected.
    loadBoqItemsAndEdits(selectedBoqVersionId || null);
  }, [selectedBoqVersionId, loadBoqItemsAndEdits, refreshKey]);

  useEffect(() => {
    const activeVersionId = selectedBoqVersionId || selectedBomVersionId;
    if (activeVersionId && !selectedBoqVersionId) {
      // It's a BOM version, fetch local finalize lock
      apiFetch("/api/global-settings")
        .then(res => res.json())
        .then(settings => {
          setBomFinalizeLocked(settings[`finalize_lock_${activeVersionId}`] === true);
        })
        .catch(console.error);
    } else {
      setBomFinalizeLocked(false);
    }
  }, [selectedBomVersionId, selectedBoqVersionId]);

  // Sync categoryOrder state whenever availableCategories changes.
  // NOTE: availableCategories is recomputed (new array reference) on every
  // boqItems mutation (e.g. saving an override rate, toggling ₹/%), even when
  // the actual set of categories hasn't changed. Previously this effect did
  // setCategoryOrder(availableCategories) unconditionally, which clobbered any
  // in-progress manual category reorder (drag or arrow buttons) back to the
  // last-saved order. Now we only reset when categories were actually added
  // or removed, and in that case we preserve the existing order for
  // categories that are still present and just append/remove as needed.
  useEffect(() => {
    setCategoryOrder(prev => {
      const nextSet = new Set(availableCategories);
      const sameSet =
        prev.length === availableCategories.length &&
        prev.every(c => nextSet.has(c));
      if (sameSet) {
        // No actual category change — keep current (possibly user-reordered) list as-is.
        return prev;
      }
      // Categories were added or removed: keep current order for categories still
      // present, and fold in any new ones with new Demolishing categories pinned to
      // the front and new Cleaning categories pinned to the back (same rule as the
      // very first default), instead of just appending them wherever they land.
      return mergeCategoryOrder(prev, availableCategories);
    });
  }, [availableCategories]);

  useEffect(() => {
    try {
      const qs = search || "";
      const params = new URLSearchParams(qs);
      const projectParam = params.get("project");
      const bomParam = params.get("bom");
      const boqParam = params.get("boq");

      if (projectParam) {
        // IMPORTANT: don't mark the restore attempt "done" (which arms the
        // URL-sync/write effect below) until the projects list has actually
        // finished loading. `projects` starts out as [] while the initial
        // fetch is in flight, so on the very first render this project id
        // would never be found — if we armed the write effect right then,
        // it would see nothing selected yet and immediately overwrite the
        // URL back to a bare "/finalize-bom", wiping out ?project=...&boq=...
        // before we ever got a real chance to restore it (this was exactly
        // the refresh bug: the URL params were stripped instantly).
        if (loading) return;
        if (projectParam !== selectedProjectId) {
          const exists = projects.find((p) => p.id === projectParam);
          if (exists) {
            // Stash the BOM/BOQ version ids from the URL so loadVersions()
            // (triggered by the selectedProjectId change below) can apply
            // them once the version lists come back — restores the exact
            // view the user had before a page refresh instead of always
            // falling back to the default auto-selected version.
            pendingRestoreBomVersionIdRef.current = bomParam || null;
            pendingRestoreBoqVersionIdRef.current = boqParam || null;
            setSelectedProjectId(projectParam);
          }
        }
      }
      didInitialUrlRestoreRef.current = true;
    } catch (e) {
      didInitialUrlRestoreRef.current = true;
    }
  }, [search, projects, loading]);

  // Keep the URL in sync with the current selection (project / BOM version /
  // BOQ version) so that refreshing the page — or bookmarking/sharing the
  // link — reopens the same Finalize BOQ view instead of dropping back to
  // the project picker. Uses `replace` so it doesn't spam browser history.
  // Waits for the initial URL-restore attempt above so it doesn't wipe out
  // an incoming ?project=... link before that effect has had a chance to
  // read it.
  useEffect(() => {
    if (!didInitialUrlRestoreRef.current) return;
    const basePath = typeof location === "string" && location ? location : "/finalize-bom";
    const params = new URLSearchParams();
    if (selectedProjectId) params.set("project", selectedProjectId);
    if (selectedBomVersionId) params.set("bom", selectedBomVersionId);
    if (selectedBoqVersionId) params.set("boq", selectedBoqVersionId);
    const qs = params.toString();
    // useSearch() returns the query string WITHOUT a leading "?" (or "" when
    // absent) — compare against that same shape before deciding to navigate.
    if (qs !== (search || "")) {
      setLocation(qs ? `${basePath}?${qs}` : basePath, { replace: true });
    }
  }, [selectedProjectId, selectedBomVersionId, selectedBoqVersionId]);

  // Project creation moved to dedicated Create Project page

  const handleAddFinalized = async () => {
    if (!selectedProjectId) return;
    try {
      const response = await apiFetch("/api/boq-items/finalized", { headers: {} });
      if (response.ok) {
        const data = await response.json();
        setFinalizedItems(data.items || []);
        setShowFinalizedPicker(true);
      } else {
        toast({ title: "Error", description: "Failed to load finalized items", variant: "destructive" });
      }
    } catch (e) {
      console.error("Failed to load finalized items", e);
      toast({ title: "Error", description: "Failed to load finalized items", variant: "destructive" });
    }
  };

  const handleSelectFinalizedItem = async (originalItem: any) => {
    if (!selectedProjectId || !activeVersionId) return;

    try {
      const tableData = typeof originalItem.table_data === 'string'
        ? JSON.parse(originalItem.table_data)
        : originalItem.table_data;

      const response = await apiFetch("/api/boq-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: selectedProjectId,
          version_id: activeVersionId,
          estimator: originalItem.estimator,
          table_data: tableData, // Copy exact data including is_finalized flag
        }),
      });

      if (response.ok) {
        const newItem = await response.json();
        const td = newItem.table_data;

        // Initialize local state for the new item
        if (Array.isArray(td.finalize_columns)) {
          setCustomColumns(prev => ({ ...prev, [newItem.id]: td.finalize_columns }));
        }
        if (td.finalize_column_values) {
          setCustomColumnValues(prev => ({ ...prev, [newItem.id]: td.finalize_column_values }));
        }
        if (td.finalize_description) {
          setProductDescriptions(prev => ({ ...prev, [newItem.id]: td.finalize_description }));
        }
        if (td.targetRequiredQty !== undefined && td.targetRequiredQty !== null) {
          setProductQuantities(prev => ({ ...prev, [newItem.id]: String(td.targetRequiredQty) }));
        } else if (td.finalize_qty !== undefined && td.finalize_qty !== null) {
          setProductQuantities(prev => ({ ...prev, [newItem.id]: String(td.finalize_qty) }));
        }
        if (td.finalize_unit) {
          setProductUnits(prev => ({ ...prev, [newItem.id]: td.finalize_unit }));
        }
        if (td.finalize_override_rate) {
          setOverrideRates(prev => ({ ...prev, [newItem.id]: String(td.finalize_override_rate) }));
        }
        if (td.finalize_override_type) {
          setOverrideTypes(prev => ({ ...prev, [newItem.id]: td.finalize_override_type }));
        } else {
          // No saved override type on this new item — match whatever mode
          // ("%" or "value") the rest of the sheet is currently using,
          // instead of hardcoding 'value'. Hardcoding it here used to force
          // brand-new rows into flat ₹-replace mode even when every other
          // row was computing a % markup, making the new row's Total (L)
          // look like it was "just adding" the raw override number instead
          // of applying it as a percentage.
          setOverrideTypes(prev => ({ ...prev, [newItem.id]: globalOverrideType ?? 'percentage' }));
        }

        setBoqItems(prev => [...prev, newItem]);
        setShowFinalizedPicker(false);
        toast({ title: "Success", description: "Added finalized item" });
        loadBoqItemsAndEdits(selectedBoqVersionId || selectedBomVersionId);
      } else {
        throw new Error("Failed to add item");
      }
    } catch (e) {
      console.error("Failed to add finalized item", e);
      toast({ title: "Error", description: "Failed to add item", variant: "destructive" });
    }
  };

  const handleSelectFinalizedItemWrapper = async (originalItem: any) => {
    const td = typeof originalItem.table_data === 'string' ? JSON.parse(originalItem.table_data) : originalItem.table_data;
    await handleSelectFinalizedItem(originalItem);
  };

  const updateEditedField = (itemKey: string, field: string, value: any) => {
    setEditedFields((prev) => {
      const next = {
        ...prev,
        [itemKey]: {
          ...prev[itemKey],
          [field]: value,
        },
      };
      editedFieldsRef.current = next;
      return next;
    });
  };

  // Diffs two table_data snapshots and returns a change_log entry for every
  // VALUE field that actually differs. This is what makes the Change Log
  // catch every edit automatically, instead of only the handful of fields
  // (Description/Unit/Quantity/Override Rate) that were manually wired to
  // build a changeInfo object at their own onBlur handler. Any new value
  // field added later, or any custom column value edited from any call
  // site, is picked up here with no extra wiring needed.
  //
  // Deliberately NOT diffed (these are layout/structure, not "values" —
  // matching the Change Log dialog's own description of tracking value
  // changes): finalize_columns (column add/remove/rename), finalize_hide_
  // system_total, finalize_grand_total_column, finalize_hidden_predefined_
  // cols, is_lump_sum, frontend_computed_value. Say so if you'd also like
  // column add/remove logged as its own entry type.
  const buildAutoChangeLog = (oldTd: any, newTd: any): Array<{ field: string; oldValue: any; newValue: any }> => {
    const entries: Array<{ field: string; oldValue: any; newValue: any }> = [];
    const trackedScalarFields: Array<[string, string]> = [
      ["finalize_description", "Description"],
      ["finalize_qty", "Quantity"],
      ["finalize_unit", "Unit"],
      ["finalize_override_rate", "Override Rate"],
      ["finalize_override_type", "Override Type"],
    ];
    trackedScalarFields.forEach(([key, label]) => {
      const oldVal = oldTd?.[key] ?? "";
      const newVal = newTd?.[key] ?? "";
      if (String(oldVal) !== String(newVal)) entries.push({ field: label, oldValue: oldVal, newValue: newVal });
    });

    // Custom column values are keyed by row index -> column name -> value.
    const oldColVals = oldTd?.finalize_column_values || {};
    const newColVals = newTd?.finalize_column_values || {};
    const rowIdxs = Array.from(new Set([...Object.keys(oldColVals), ...Object.keys(newColVals)]));
    const multiRow = rowIdxs.length > 1;
    rowIdxs.forEach((rowIdxStr) => {
      const oldRow = oldColVals[rowIdxStr] || {};
      const newRow = newColVals[rowIdxStr] || {};
      const colNames = Array.from(new Set([...Object.keys(oldRow), ...Object.keys(newRow)]));
      colNames.forEach((colName) => {
        const oldVal = oldRow[colName] ?? "";
        const newVal = newRow[colName] ?? "";
        if (String(oldVal) !== String(newVal)) {
          entries.push({ field: multiRow ? `${colName} (row ${Number(rowIdxStr) + 1})` : colName, oldValue: oldVal, newValue: newVal });
        }
      });
    });
    return entries;
  };

  const saveItemLayout = async (boqItemId: string, updatedCols?: any[], updatedVals?: any, updatedDesc?: string, updatedQty?: string, updatedOverrideRate?: string, updatedUnit?: string, updatedHiddenPredefinedCols?: Record<string, boolean>, updatedOverrideType?: "value" | "percentage", changeInfo?: { field: string; oldValue: any; newValue: any } | Array<{ field: string; oldValue: any; newValue: any }>) => {
    try {
      const boqItem = boqItems.find(i => i.id === boqItemId);
      if (!boqItem) return;

      let existingTd = boqItem.table_data || {};
      if (typeof existingTd === "string") {
        try { existingTd = JSON.parse(existingTd); } catch { existingTd = {}; }
      }

      const currentUnit = updatedUnit !== undefined ? updatedUnit : (productUnits[boqItemId] ?? "");
      const isLS = currentUnit.toLowerCase() === 'ls' || existingTd.is_lump_sum === true;

      const updatedTd = {
        ...existingTd,
        finalize_columns: updatedCols !== undefined ? updatedCols : (customColumns[boqItemId] || []),
        finalize_column_values: updatedVals !== undefined ? updatedVals : (customColumnValues[boqItemId] || {}),
        finalize_description: updatedDesc !== undefined ? updatedDesc : (productDescriptions[boqItemId] ?? existingTd.finalize_description ?? ""),
        finalize_qty: updatedQty !== undefined ? updatedQty : (productQuantities[boqItemId] ?? null),
        finalize_unit: updatedUnit !== undefined ? updatedUnit : (productUnits[boqItemId] ?? null),
        finalize_override_rate: updatedOverrideRate !== undefined ? updatedOverrideRate : (overrideRates[boqItemId] ?? null),
        finalize_override_type: updatedOverrideType !== undefined ? updatedOverrideType : (overrideTypes[boqItemId] ?? "value"),
        finalize_hide_system_total: hideSystemTotalFooter,
        finalize_grand_total_column: grandTotalColumn,
        finalize_hidden_predefined_cols: updatedHiddenPredefinedCols !== undefined ? updatedHiddenPredefinedCols : hiddenPredefinedCols,
        is_lump_sum: isLS,
        frontend_computed_value: calculatedColumnTotals.itemFinalValues[boqItemId],
      };

      // Merge whatever the caller explicitly built (kept first/preferred,
      // since it's already curated wording for that call site) with
      // anything the generic diff above also caught, skipping duplicates
      // by field name so a field isn't logged twice in one save.
      const manualEntries = Array.isArray(changeInfo) ? changeInfo.filter(Boolean) : (changeInfo ? [changeInfo] : []);
      const manualFields = new Set(manualEntries.map((e) => e.field));
      const autoEntries = buildAutoChangeLog(existingTd, updatedTd).filter((e) => !manualFields.has(e.field));
      const mergedChangeLog = [...manualEntries, ...autoEntries];

      const resp = await apiFetch(`/api/boq-items/${boqItemId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // change_log now carries every VALUE field that actually changed in
        // this save (auto-detected via diff, above) — not just the field(s)
        // a given call site happened to wire up manually. Column layout
        // changes (add/remove/clone/hide) are still excluded on purpose;
        // see buildAutoChangeLog's comment.
        body: JSON.stringify({ table_data: updatedTd, change_log: mergedChangeLog.length > 0 ? mergedChangeLog : undefined }),
      });

      if (resp.ok) {
        setBoqItems(prev => prev.map(i =>
          i.id === boqItemId ? { ...i, table_data: updatedTd } : i
        ));
      } else {
        throw new Error("Save failed");
      }
    } catch (e) {
      console.error("Failed to save item layout:", e);
      toast({ title: "Error", description: "Failed to persist changes to database", variant: "destructive" });
    }
  };

  const handleDeleteColumn = async (boqItemId: string, colIdx: number) => {
    const colName = customColumns[boqItemId][colIdx].name;
    openDeleteConfirm(`Delete Column "${colName}"?`, colName, async (action) => {
      const nextCols = [...(customColumns[boqItemId] || [])];
      nextCols.splice(colIdx, 1);

      const itemValues = { ...(customColumnValues[boqItemId] || {}) };
      Object.keys(itemValues).forEach((rowIdxStr) => {
        const rowIdx = parseInt(rowIdxStr);
        const rowVals = { ...itemValues[rowIdx] };
        delete rowVals[colName];
        itemValues[rowIdx] = rowVals;
      });

      setCustomColumns((prev) => ({ ...prev, [boqItemId]: nextCols }));
      setCustomColumnValues((prev) => ({ ...prev, [boqItemId]: itemValues }));

      await saveItemLayout(boqItemId, nextCols, itemValues);
      toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: `Column "${colName}" removed and saved.` });
    });
  };

  const handleCloneColumn = async (boqItemId: string, colIdx: number) => {
    const originalCol = customColumns[boqItemId][colIdx];
    const newColName = `${originalCol.name} (Copy)`;

    const nextCols = [...(customColumns[boqItemId] || []), { ...originalCol, name: newColName }];

    const itemValues = { ...(customColumnValues[boqItemId] || {}) };
    Object.keys(itemValues).forEach((rowIdxStr) => {
      const rowIdx = parseInt(rowIdxStr);
      const rowVals = { ...(itemValues[rowIdx] || {}) };
      if (rowVals[originalCol.name] !== undefined) {
        rowVals[newColName] = rowVals[originalCol.name];
      }
      itemValues[rowIdx] = rowVals;
    });

    // Strategy: We check the value AFTER clonning. 
    // Since cloning just copies a column, it might increase the project value if the column is part of the total.
    // However, usually cloning doesn't immediately change the 'totalValueSum' unless it's a total column (which we don't allow cloning easily).
    // But to be safe, we wrap it.
    setCustomColumns((prev) => ({ ...prev, [boqItemId]: nextCols }));
    setCustomColumnValues((prev) => ({ ...prev, [boqItemId]: itemValues }));

    await saveItemLayout(boqItemId, nextCols, itemValues);
    toast({ title: "Column Cloned", description: `Column "${originalCol.name}" cloned to "${newColName}" and saved.` });
  };

  const handleGlobalCalculation = async (colName: string, base: number, multiplier: number, baseSource: string = "manual", operator: string = "%", multiplierSource: string = "manual") => {
    // Better approach: Since currentProjectValue is reactive to state, 
    // but withBudgetCheck needs to know the FUTURE value before we update state.
    // We'll use a pragmatic approach: if the multiplier/item changes, we check if it increases.

    // Hard cap: Supply Rate + Labour Rate can never exceed 100% overall. Global settings
    // apply one value to every item, so we cap against the first item's saved column
    // definitions (same reference the rest of this function already treats as "the" config).
    if (multiplierSource === "manual" && operator === "%") {
      const firstItemId = boqItems[0]?.id;
      const referenceCols = firstItemId ? (customColumns[firstItemId] || []) : allCols;
      multiplier = clampSupplyLabourPercent(referenceCols, colName, multiplier);
    }

    if (activeVersionId) {
      const oldSettings = globalColSettings[colName] || {};
      const globalColDef = allCols.find(c => c.name === colName);
      const oldBaseSource = oldSettings.baseSource || ((globalColDef as any)?.isPercentage ? "Total Value (₹)" : "manual");
      const oldOperator = oldSettings.operator || "%";
      const oldMultiplierSource = oldSettings.multiplierSource || "manual";

      if (oldBaseSource !== baseSource) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Base Source)`, oldValue: oldBaseSource, newValue: baseSource, itemName: `Column: ${colName}` })
        }).catch(() => { });
      }
      if (oldOperator !== operator) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Operator)`, oldValue: oldOperator, newValue: operator, itemName: `Column: ${colName}` })
        }).catch(() => { });
      }
      if (oldMultiplierSource !== multiplierSource) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Multiplier Source)`, oldValue: oldMultiplierSource, newValue: multiplierSource, itemName: `Column: ${colName}` })
        }).catch(() => { });
      }
    }

    setGlobalColSettings(prev => ({
      ...prev,
      [colName]: { baseValue: base, percentageValue: multiplier, baseSource, operator, multiplierSource }
    }));

    const nextColsMap: any = {};
    const nextValsMap: any = {};

    boqItems.forEach(item => {
      let itemCols = [...(customColumns[item.id] || [])];
      let colIdx = itemCols.findIndex(c => c.name === colName);

      if (colIdx === -1) {
        const globalCol = allCols.find(c => c.name === colName);
        if (globalCol) itemCols.push({ ...globalCol });
        else itemCols.push({ name: colName, isTotal: false });
        colIdx = itemCols.length - 1;
      }

      const newRowMultiplier = multiplier;

      let td = item.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      const { itemRate, itemQty } = getItemMetrics(td);
      const displayQty = getEffectiveQty(td, item.id, productQuantities, productUnits, itemQty);

      const oRateRaw = parseFloat((overrideRates[item.id] ?? globalOverrideValue) || "0") || 0;
      const itemOverrideType = overrideTypes[item.id] ?? globalOverrideType ?? "value";
      const effectiveOverrideRate = itemOverrideType === "percentage" ? (itemRate * oRateRaw / 100) : oRateRaw;
      const srcCtx: SrcCtx = {
        totalVal: itemRate * displayQty, rate: itemRate, qty: displayQty,
        overrideRate: effectiveOverrideRate, overrideTotal: effectiveOverrideRate * displayQty,
        rowCalc: {}, customVals: customColumnValues[item.id]?.[0] || {},
      };
      const rowBase = baseSource === "manual" ? base : resolveSource(baseSource, srcCtx);

      itemCols[colIdx] = {
        ...itemCols[colIdx],
        baseValue: base,
        percentageValue: newRowMultiplier,
        baseSource,
        operator,
        multiplierSource
      };
      const updatedCols = itemCols;
      nextColsMap[item.id] = updatedCols;

      const rowMultiplierVal = multiplierSource === "manual" ? newRowMultiplier : resolveSource(multiplierSource, srcCtx);
      const calculated = applyOperator(rowBase, rowMultiplierVal, operator);

      const itemVals = { ...(customColumnValues[item.id] || {}) };
      itemVals[0] = { ...(itemVals[0] || {}), [colName]: calculated.toFixed(2) };
      nextValsMap[item.id] = itemVals;
    });

    setCustomColumns(prev => ({ ...prev, ...nextColsMap }));
    setCustomColumnValues(prev => ({ ...prev, ...nextValsMap }));

    await Promise.all(boqItems.map(item =>
      saveItemLayout(item.id, nextColsMap[item.id], nextValsMap[item.id])
    ));
  };

  const handleItemCalculation = async (boqItemId: string, colName: string, multiplier: number, operator: string = "%", multiplierSource: string = "manual", baseSourceOverride?: string) => {
    const item = boqItems.find(i => i.id === boqItemId);
    if (!item) return;

    let itemCols = [...(customColumns[item.id] || [])];
    let colIdx = itemCols.findIndex(c => c.name === colName);

    if (colIdx === -1) {
      const globalCol = allCols.find(c => c.name === colName);
      if (!globalCol) return;
      itemCols.push({ ...globalCol });
      colIdx = itemCols.length - 1;
    }

    const itemCol = itemCols[colIdx];
    const oldBaseSource = itemCol.baseSource || "Total Value (₹)";
    const oldOperator = itemCol.operator || "%";
    const oldMultiplierSource = itemCol.multiplierSource || "manual";

    // Hard cap: Supply Rate + Labour Rate can never exceed 100% for this row.
    // (itemCols/colIdx reflect the OTHER column's already-saved value, since this
    // column's own entry hasn't been written yet.)
    if (multiplierSource === "manual" && operator === "%") {
      multiplier = clampSupplyLabourPercent(itemCols, colName, multiplier);
    }

    const baseSource = baseSourceOverride || itemCol.baseSource || "Total Value (₹)";

    if (activeVersionId) {
      let td2 = item.table_data || {};
      if (typeof td2 === "string") try { td2 = JSON.parse(td2); } catch { td2 = {}; }
      const resolvedItemName = td2.product_name || item.estimator || "Unknown Item";

      if (oldBaseSource !== baseSource) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Base Source)`, oldValue: oldBaseSource, newValue: baseSource, itemName: resolvedItemName, itemId: boqItemId })
        }).catch(() => { });
      }
      if (oldOperator !== operator) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Operator)`, oldValue: oldOperator, newValue: operator, itemName: resolvedItemName, itemId: boqItemId })
        }).catch(() => { });
      }
      if (oldMultiplierSource !== multiplierSource) {
        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ field: `${colName} (Multiplier Source)`, oldValue: oldMultiplierSource, newValue: multiplierSource, itemName: resolvedItemName, itemId: boqItemId })
        }).catch(() => { });
      }
    }

    let td = item.table_data || {};
    if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
    const { itemRate, itemQty } = getItemMetrics(td);
    const displayQty = getEffectiveQty(td, item.id, productQuantities, productUnits, itemQty);
    const oRateRaw = parseFloat((overrideRates[item.id] ?? globalOverrideValue) || "0") || 0;
    const itemOverrideType = overrideTypes[item.id] ?? globalOverrideType ?? "value";
    const effectiveOverrideRate = itemOverrideType === "percentage" ? (itemRate * oRateRaw / 100) : oRateRaw;
    const srcCtx: SrcCtx = {
      totalVal: itemRate * displayQty, rate: itemRate, qty: displayQty,
      overrideRate: effectiveOverrideRate, overrideTotal: effectiveOverrideRate * displayQty,
      rowCalc: {}, customVals: customColumnValues[item.id]?.[0] || {},
    };
    const rowBase = baseSource === "manual" ? 0 : resolveSource(baseSource, srcCtx);
    const rowMultiplierVal = multiplierSource === "manual" ? multiplier : resolveSource(multiplierSource, srcCtx);
    const calculated = applyOperator(rowBase, rowMultiplierVal, operator);

    itemCols[colIdx] = {
      ...itemCols[colIdx],
      baseSource,
      percentageValue: multiplier,
      operator,
      multiplierSource
    };
    const updatedCols = itemCols;

    const itemVals = { ...(customColumnValues[item.id] || {}) };
    itemVals[0] = { ...(itemVals[0] || {}), [colName]: calculated.toFixed(2) };

    setCustomColumns(prev => ({ ...prev, [item.id]: updatedCols }));
    setCustomColumnValues(prev => ({ ...prev, [item.id]: itemVals }));

    await saveItemLayout(item.id, updatedCols, itemVals);
  };

  // ── Clear Formula ─────────────────────────────────────────────────────────
  // Resets formula/calculation settings for ONE column across all items.
  // Only that column's baseSource/multiplier/operator are touched.
  // All other columns, rows, and DB fields remain completely unaffected.
  const handleClearColumnFormula = async (colName: string) => {
    if (!confirm(`Clear formula for column "${colName}"?\n\nThe auto-calculated values will be reset to blank so you can enter new values or configure a new formula manually.\n\nAll other columns and data will remain unchanged.`)) return;

    // Reset globalColSettings for this column to plain manual mode
    setGlobalColSettings((prev: any) => ({
      ...prev,
      [colName]: {
        baseValue: 0,
        percentageValue: 0,
        baseSource: "manual",
        operator: "%",
        multiplierSource: "manual"
      }
    }));

    const nextColsMap: any = {};
    const nextValsMap: any = {};

    boqItems.forEach(item => {
      // Reset only this column's formula; leave every other column definition as-is
      const itemCols = (customColumns[item.id] || []).map((c: any) => {
        if (c.name !== colName) return c;
        return {
          ...c,
          baseSource: "manual",
          percentageValue: 0,
          baseValue: 0,
          operator: "%",
          multiplierSource: "manual",
          isPercentage: false,
        };
      });
      nextColsMap[item.id] = itemCols;

      // Clear only the stored computed value for this column
      // so the cell shows blank and the user can type freely
      const itemVals: any = { ...(customColumnValues[item.id] || {}) };
      Object.keys(itemVals).forEach(rowIdxStr => {
        const ri = parseInt(rowIdxStr);
        const rowVals = { ...(itemVals[ri] || {}) };
        delete rowVals[colName];
        itemVals[ri] = rowVals;
      });
      nextValsMap[item.id] = itemVals;
    });

    setCustomColumns((prev: any) => ({ ...prev, ...nextColsMap }));
    setCustomColumnValues((prev: any) => ({ ...prev, ...nextValsMap }));

    // Persist to DB — only finalize_columns + finalize_column_values change;
    // every other field in table_data is preserved by saveItemLayout
    await Promise.all(boqItems.map(item =>
      saveItemLayout(item.id, nextColsMap[item.id], nextValsMap[item.id])
    ));

    toast({
      title: "Formula Cleared",
      description: `Formula for "${colName}" has been reset. You can now enter values manually or set a new formula.`
    });
  };

  // ── Apply Formula Mode ───────────────────────────────────────────────────
  // Enables formula/calculation options for ONE column across all items.
  // Sets default formula properties (isPercentage: true) so selectors show up.
  const handleApplyColumnFormula = async (colName: string) => {
    setGlobalColSettings((prev: any) => ({
      ...prev,
      [colName]: {
        baseValue: 0,
        percentageValue: 0,
        baseSource: "Total Value (₹)",
        operator: "%",
        multiplierSource: "manual"
      }
    }));

    const nextColsMap: any = {};
    boqItems.forEach(item => {
      const itemCols = (customColumns[item.id] || []).map((c: any) => {
        if (c.name !== colName) return c;
        return {
          ...c,
          isPercentage: true,
          baseSource: "Total Value (₹)",
          percentageValue: 0,
          baseValue: 0,
          operator: "%",
          multiplierSource: "manual"
        };
      });
      nextColsMap[item.id] = itemCols;
    });

    setCustomColumns((prev: any) => ({ ...prev, ...nextColsMap }));

    await Promise.all(boqItems.map(item =>
      saveItemLayout(item.id, nextColsMap[item.id])
    ));

    toast({
      title: "Formula Mode Enabled",
      description: `Formula options for "${colName}" are now visible. You can select the formula inputs in the column header.`
    });
  };

  // ── Load Override Rates from Selected Version ──────────────────────────────
  // Safely loads the override rates (₹ or %) used in any selected version
  // of the same project and applies them to the current version.
  // Preserves all other columns and database rows completely.
  const handleOpenHistoryDialog = () => {
    if (!activeVersion) {
      toast({ title: "Error", description: "No active version is currently selected.", variant: "destructive" });
      return;
    }

    if (historyAvailableVersions.length === 0) {
      toast({
        title: "No Other Versions Available",
        description: `This is the only version (${activeVersion.type === 'bom' ? 'BOM' : 'BOQ'} V${activeVersion.version_number}) available. No other versions were found to load overrides from.`,
      });
      return;
    }

    // Default to the first available version
    setHistoryTargetVersionId(historyAvailableVersions[0].id);
    setIsHistoryDialogOpen(true);
  };

  const handleLoadOverrideFromSelectedVersion = async () => {
    if (!historyTargetVersionId) return;

    const targetVer = historyAvailableVersions.find(v => v.id === historyTargetVersionId);
    if (!targetVer) return;

    setIsHistoryDialogOpen(false);

    try {
      const resp = await apiFetch(`/api/boq-items/version/${encodeURIComponent(historyTargetVersionId)}`);
      if (!resp.ok) throw new Error("Failed to fetch items from the selected version.");

      const data = await resp.json();
      const prevItems: any[] = data.items || [];

      if (prevItems.length === 0) {
        toast({
          title: "No Items Found",
          description: `Version ${targetVer.version_number} has no items.`,
          variant: "destructive"
        });
        return;
      }

      // Helper to resolve product name for consistent comparisons
      const getDerivedProductName = (item: any) => {
        let td = item.table_data || {};
        if (typeof td === "string") {
          try { td = JSON.parse(td); } catch { td = {}; }
        }
        const derived = td.product_name || item.estimator || "";
        if (derived === "Manual Product" || derived === "Manual" || item.estimator === "manual_product" || item.estimator === "Manual") {
          const step11 = Array.isArray(td.step11_items) ? td.step11_items : [];
          return (step11[0]?.title || step11[0]?.description || derived).toString().trim().toLowerCase();
        }
        return derived.toString().trim().toLowerCase();
      };

      // Helper to generate a composite unique key for strict structural matches
      const getCompositeKey = (item: any) => {
        let td = item.table_data || {};
        if (typeof td === "string") {
          try { td = JSON.parse(td); } catch { td = {}; }
        }
        const prodId = td.product_id ? String(td.product_id).trim().toLowerCase() : "";
        const prodName = getDerivedProductName(item);
        const category = (td.category_name || td.category || item.category || "General").toString().trim().toLowerCase();
        const desc = (td.finalize_description || td.subcategory || "").toString().trim().toLowerCase();
        return `${prodId}|${prodName}|${category}|${desc}`;
      };

      // 1. Resolve past global override rate and type (from the column header inputs of the past version)
      let pastGlobalRate = "";
      let pastGlobalType: "value" | "percentage" = "value";

      const rates = prevItems
        .map((item: any) => {
          let td = item.table_data || {};
          if (typeof td === "string") {
            try { td = JSON.parse(td); } catch { td = {}; }
          }
          return td.finalize_override_rate ? String(td.finalize_override_rate) : "";
        })
        .filter(r => parseFloat(r) > 0);

      if (rates.length > 0) {
        pastGlobalRate = rates[0]; // Take the first non-zero override rate as the past global rate
      }

      const types = prevItems.map((item: any) => {
        let td = item.table_data || {};
        if (typeof td === "string") {
          try { td = JSON.parse(td); } catch { td = {}; }
        }
        return td.finalize_override_type || "value";
      });
      const pctCount = types.filter(t => t === 'percentage').length;
      const valCount = types.filter(t => t === 'value').length;
      pastGlobalType = pctCount > valCount ? 'percentage' : 'value';

      // Map matching overrides from the selected version using both composite keys and simple keys
      const compositeOverrides: { [key: string]: { rate: string; type: "value" | "percentage" } } = {};
      const keyOverrides: { [key: string]: { rate: string; type: "value" | "percentage" } } = {};

      prevItems.forEach((item: any) => {
        let td = item.table_data || {};
        if (typeof td === "string") {
          try { td = JSON.parse(td); } catch { td = {}; }
        }

        if (td.finalize_override_rate !== undefined && td.finalize_override_rate !== null) {
          const overrideObj = {
            rate: String(td.finalize_override_rate),
            type: td.finalize_override_type || "value"
          };

          // 1. Map to composite key
          const compKey = getCompositeKey(item);
          compositeOverrides[compKey] = overrideObj;

          // 2. Map to derived product name or product id
          const productId = td.product_id ? String(td.product_id).trim().toLowerCase() : "";
          const prodName = getDerivedProductName(item);
          const simpleKey = productId || prodName;
          if (simpleKey) {
            keyOverrides[simpleKey] = overrideObj;
          }
        }
      });

      const updatedRates: { [id: string]: string } = { ...overrideRates };
      const updatedTypes: { [id: string]: "value" | "percentage" } = { ...overrideTypes };
      let matchCount = 0;

      const updates = boqItems.map((item, idx) => {
        let td = item.table_data || {};
        if (typeof td === "string") {
          try { td = JSON.parse(td); } catch { td = {}; }
        }

        const compKey = getCompositeKey(item);
        const productId = td.product_id ? String(td.product_id).trim().toLowerCase() : "";
        const prodName = getDerivedProductName(item);
        const simpleKey = productId || prodName;

        let match: { rate: string; type: "value" | "percentage" } | null = null;

        // Try strict composite key match first
        if (compositeOverrides[compKey]) {
          match = compositeOverrides[compKey];
        }
        // Fallback 1: Simple key match (product_id or derived product name)
        else if (simpleKey && keyOverrides[simpleKey]) {
          match = keyOverrides[simpleKey];
        }
        // Fallback 2: Row index match (if names and positions correspond)
        else if (prevItems[idx]) {
          const prevItem = prevItems[idx];
          let prevTd = prevItem.table_data || {};
          if (typeof prevTd === "string") {
            try { prevTd = JSON.parse(prevTd); } catch { prevTd = {}; }
          }
          if (prevTd.finalize_override_rate !== undefined && prevTd.finalize_override_rate !== null) {
            const prevProdName = getDerivedProductName(prevItem);
            // If the item names match, or both are manual products at the same position
            if (prevProdName === prodName || (simpleKey === "" && prevProdName === "")) {
              match = {
                rate: String(prevTd.finalize_override_rate),
                type: prevTd.finalize_override_type || "value"
              };
            }
          }
        }

        // Fallback 3: If still no match, apply the global header values from the past version!
        if (!match && pastGlobalRate) {
          match = {
            rate: pastGlobalRate,
            type: pastGlobalType
          };
        }

        if (match) {
          updatedRates[item.id] = match.rate;
          updatedTypes[item.id] = match.type;
          matchCount++;

          return saveItemLayout(
            item.id,
            undefined,
            undefined,
            undefined,
            undefined,
            match.rate,
            undefined,
            undefined,
            match.type
          );
        }
        return Promise.resolve();
      });

      await Promise.all(updates);

      setOverrideRates(updatedRates);
      setOverrideTypes(updatedTypes);

      // Dynamically select global override value/type based on the newly loaded values
      const rateValues = Object.values(updatedRates);
      if (rateValues.length > 0) {
        const nonZero = rateValues.filter(v => parseFloat(v) > 0);
        if (nonZero.length > 0) {
          setGlobalOverrideValue(nonZero[0]);
        }
      }

      const typeValues = Object.values(updatedTypes);
      const percentageCount = typeValues.filter(t => t === 'percentage').length;
      const valueCount = typeValues.filter(t => t === 'value').length;
      setGlobalOverrideType(percentageCount > valueCount ? 'percentage' : 'value');

      toast({
        title: "Overrides Loaded Successfully",
        description: `Successfully imported override rates for ${matchCount} items from Version ${targetVer.version_number}.`
      });
    } catch (err) {
      console.error("Failed to load version overrides:", err);
      toast({
        title: "Error",
        description: "Failed to load override rates from the selected version. Please try again.",
        variant: "destructive"
      });
    }
  };
  // ─────────────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────

  const getEditedValue = (
    itemKey: string,
    field: string,
    originalValue: any,
  ) => {
    return (
      editedFields[itemKey]?.[
      field as keyof (typeof editedFields)[keyof typeof editedFields]
      ] ?? originalValue
    );
  };

  const handleSaveProject = async () => {
    if (!activeVersionId) return;
    try {
      // Permanently save the current edited fields to the database (use ref to avoid race)
      const payload = editedFieldsRef.current || {};
      const response = await apiFetch(
        `/api/boq-versions/${encodeURIComponent(activeVersionId)}/save-edits`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ editedFields: payload }),
        },
      );

      if (response.ok) {
        // Prefer authoritative data from server when available (server will return
        // `updatedItems`). If not present, fall back to optimistic merge + reload.
        let saveResp: any = null;
        try {
          saveResp = await response.json();
        } catch (e) {
          // ignore non-JSON
        }

        if (saveResp?.updatedItems && saveResp.updatedItems.length > 0) {
          setBoqItems((prev) => {
            const byId = new Map(prev.map((i) => [i.id, i]));
            for (const up of saveResp.updatedItems) {
              const td = typeof up.table_data === "string" ? JSON.parse(up.table_data) : up.table_data;
              const existing = byId.get(up.id) || {};
              byId.set(up.id, { ...existing, ...up, table_data: td });
            }
            return prev.map((p) => {
              const updated = byId.get(p.id);
              return updated ? updated : p;
            });
          });
          setEditedFields({});
          editedFieldsRef.current = {};
        } else {
          setBoqItems((prev) =>
            prev.map((item) => {
              const keys = Object.keys(editedFields).filter((k) => k.startsWith(`${item.id}-`));
              if (keys.length === 0) return item;

              const tableData =
                typeof item.table_data === "string"
                  ? JSON.parse(item.table_data)
                  : { ...(item.table_data || {}) };
              const step11_items = Array.isArray(tableData.step11_items)
                ? [...tableData.step11_items]
                : [];

              for (const key of keys) {
                const idxStr = key.substring(key.lastIndexOf("-") + 1);
                const idx = parseInt(idxStr, 10);
                const fields = editedFields[key] || {};
                if (step11_items[idx]) {
                  step11_items[idx] = { ...step11_items[idx], ...fields };
                }
              }

              return { ...item, table_data: { ...tableData, step11_items } };
            }),
          );

          try {
            const loadResponse = await apiFetch(
              `/api/boq-items/version/${encodeURIComponent(activeVersionId)}`,
              { headers: {} },
            );

            if (loadResponse.ok) {
              const data = await loadResponse.json();
              setBoqItems(data.items || []);
              setEditedFields({});
              editedFieldsRef.current = {};
            } else {
              console.warn("[FinalizeBoq] Failed to reload items after save; keeping optimistic local state");
            }
          } catch (loadErr) {
            console.error("[FinalizeBoq] Failed to reload items after save:", loadErr);
          }
        }

        toast({
          title: "Success",
          description: "Draft saved",
        });
      } else {
        const errText = await response.text().catch(() => null);
        throw new Error("Failed to save edits" + (errText ? `: ${errText}` : ""));
      }
    } catch (err) {
      console.error("Failed to save project:", err);
      toast({
        title: "Error",
        description: `Failed to save ${activeVersion?.type === 'boq' ? 'BOQ' : 'BOM'} version`,
        variant: "destructive",
      });
    }
  };

  const handleToggleVersionDisabled = async (versionId: string, isDisabled: boolean) => {
    try {
      const resp = await apiFetch(`/api/boq-versions/${encodeURIComponent(versionId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_disabled: isDisabled })
      });

      if (resp.ok) {
        toast({ title: isDisabled ? "Version Disabled" : "Version Enabled", description: `BOM Version ${isDisabled ? "hidden" : "restored"}.` });
        // Refresh versions
        if (selectedProjectId) {
          const vResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=bom`);
          if (vResp.ok) {
            const data = await vResp.json();
            setBomVersions(data.versions || []);
            // If we disabled the active version, deselect it
            if (isDisabled && selectedBomVersionId === versionId) {
              setSelectedBomVersionId(null);
            }
          }
        }
      } else {
        throw new Error("Failed to update version status");
      }
    } catch (e) {
      console.error(e);
      toast({ title: "Error", description: "Failed to update version", variant: "destructive" });
    }
  };

  const handleFinanceSubmitForApproval = async () => {
    if (!activeVersionId) return;
    try {
      if (activeVersion?.type === 'bom') {
        // Lock BOM version via global settings (same as handleSubmitVersion does for admin)
        await apiFetch(`/api/global-settings/finalize_lock_${activeVersionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: true })
        });
        setBomFinalizeLocked(true);

        // Also mark the version itself as submitted (mirrors the BOQ branch below).
        // Without this, the BOM approval never sets status/is_boq_submission, so it
        // fails the BOQ Approvals page's filter and silently never appears there.
        await apiFetch(`/api/boq-versions/${activeVersionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status: "submitted",
            is_locked: true,
            is_boq_submission: true
          }),
        });
      } else {
        await apiFetch(`/api/boq-versions/${activeVersionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status: "submitted",
            is_locked: true,
            is_boq_submission: true
          }),
        });
      }

      const boqResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`);
      if (boqResp.ok) setBoqVersions((await boqResp.json()).versions || []);

      const bomRefresh = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=bom`);
      if (bomRefresh.ok) setBomVersions((await bomRefresh.json()).versions || []);

      toast({
        title: "Success",
        description: "Version submitted for approval",
      });
    } catch (err) {
      console.error("Failed to submit for approval:", err);
      toast({
        title: "Error",
        description: "Failed to submit for approval",
        variant: "destructive",
      });
    }
  };

  const handleSubmitVersion = async () => {
    if (!activeVersionId) return;

    if (activeVersion?.type === 'bom') {
      try {
        await apiFetch(`/api/global-settings/finalize_lock_${activeVersionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: true })
        });
        setBomFinalizeLocked(true);
        toast({ title: "Success", description: "BOM version locked in Finalize BOQ" });
      } catch (err) {
        console.error("Failed to lock BOM version in Finalize BOQ:", err);
        toast({ title: "Error", description: "Failed to lock BOM version", variant: "destructive" });
      }
      return;
    }

    try {
      await apiFetch(`/api/boq-versions/${activeVersionId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "approved", is_locked: true }),
      });

      const [bomResp, boqResp] = await Promise.all([
        apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=bom`),
        apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`)
      ]);
      if (bomResp.ok) setBomVersions((await bomResp.json()).versions || []);
      if (boqResp.ok) setBoqVersions((await boqResp.json()).versions || []);

      toast({
        title: "Success",
        description: `${activeVersion?.type === 'boq' ? 'BOQ' : 'BOM'} version submitted and locked`,
      });
    } catch (err) {
      console.error("Failed to submit version:", err);
      toast({
        title: "Error",
        description: "Failed to submit version",
        variant: "destructive",
      });
    }
  };


  const handleSaveAsTemplate = async () => {
    if (!newTemplateName.trim()) {
      toast({ title: "Error", description: "Template name is required", variant: "destructive" });
      return;
    }

    const firstItemId = boqItems[0]?.id;
    if (!firstItemId) {
      toast({ title: "Error", description: "No items to capture configuration from", variant: "destructive" });
      return;
    }

    const config = {
      columns: customColumns[firstItemId] || [],
      globalColSettings: globalColSettings,
    };

    try {
      const resp = await apiFetch("/api/boq-templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newTemplateName, config }),
      });

      if (resp.ok) {
        toast({ title: "Success", description: "Template saved successfully" });
        setIsSaveTemplateDialogOpen(false);
        setNewTemplateName("");
        loadTemplates();
      } else {
        throw new Error("Save failed");
      }
    } catch (e) {
      console.error("Save template error:", e);
      toast({ title: "Error", description: "Failed to save template", variant: "destructive" });
    }
  };

  const handleDeleteTemplate = async (templateId: string) => {
    if (!templateId) return;
    const templateToDelete = templates.find((t) => t.id === templateId);
    if (!templateToDelete) return;

    openDeleteConfirm(`Delete Template "${templateToDelete.name}"?`, templateToDelete.name, async (action) => {
      try {
        const resp = await apiFetch(`/api/boq-templates/${templateId}?action=${action}`, {
          method: "DELETE",
        });

        if (resp.ok) {
          setTemplates((prev) => prev.filter((t) => t.id !== templateId));
          if (selectedTemplateId === templateId) {
            setSelectedTemplateId("");
          }
          toast({
            title: action === 'trash' ? "Moved to Trash" : "Archived",
            description: `Template "${templateToDelete.name}" removed.`,
          });
        } else {
          const errorData = await resp.json().catch(() => ({}));
          throw new Error(errorData.message || "Failed to delete template");
        }
      } catch (error: any) {
        console.error("Failed to delete template:", error);
        toast({
          title: "Error",
          description: error.message || "Failed to delete template",
          variant: "destructive",
        });
      }
    });
  };

  const handleApplyTemplate = async (templateId: string) => {
    if (isVersionSubmitted) {
      toast({ title: "Version Locked", description: "This version is locked/submitted. Templates can't be applied to a locked version.", variant: "destructive" });
      return;
    }
    const template = templates.find(t => t.id === templateId);
    if (!template) return;

    if (!confirm(`Apply template "${template.name}"? This will overwrite existing column configurations and formulas for ALL products.`)) {
      return;
    }

    try {
      const config = typeof template.config === 'string' ? JSON.parse(template.config) : template.config;
      const { columns, globalColSettings: newGlobalSettings } = config;

      if (newGlobalSettings) setGlobalColSettings(newGlobalSettings);

      // We snapshoet what we consider "original" from the template's perspective.
      // Since templates don't store row-level data (Qty/Unit/Rate), the snapshot will reflect
      // what the items looked like *immediately* after applying the template's structure.
      const snapshot: any = {
        columns: columns,
        globalSettings: newGlobalSettings || {},
        itemData: boqItems.reduce((acc, it) => {
          let td = it.table_data || {};
          if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
          acc[it.id] = {
            qty: String(getEffectiveQty(td, it.id, productQuantities, productUnits, 0)),
            rate: String(overrideRates[it.id] ?? td.finalize_override_rate ?? ""),
            unit: String(productUnits[it.id] ?? td.finalize_unit ?? ""),
            description: String(productDescriptions[it.id] ?? td.finalize_description ?? ""),
            columns: columns, // The cols from the template
          };
          return acc;
        }, {} as Record<string, any>),
        templateId: templateId,
        templateName: template.name
      };

      const updates = boqItems.map(item => {
        let td = item.table_data || {};
        if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
        const { itemRate, itemQty } = getItemMetrics(td);
        const displayQty = getEffectiveQty(td, item.id, productQuantities, productUnits, itemQty);
        const totalVal = itemRate * displayQty;
        const oRateRaw = parseFloat((overrideRates[item.id] ?? td.finalize_override_rate ?? globalOverrideValue) || "0") || 0;
        const itemOverrideType = td.finalize_override_type ?? globalOverrideType ?? "value";
        const effectiveOverrideRate = itemOverrideType === "percentage" ? (itemRate * oRateRaw / 100) : oRateRaw;

        let accumulator = 0;
        let runningTotal = oRateRaw > 0 ? effectiveOverrideRate * displayQty : totalVal;
        const rowVals: Record<string, string> = { ...(customColumnValues[item.id]?.[0] || {}) };
        const rowCalculated: Record<string, number> = {};

        columns.forEach((col: any) => {
          if (col.isTotal) {
            runningTotal += accumulator;
            accumulator = 0;
            rowCalculated[col.name] = runningTotal;
            rowVals[col.name] = runningTotal.toFixed(2);
          } else {
            let val = 0;
            const bSrc = col.baseSource;
            const op = col.operator || "%";
            const mSrc = col.multiplierSource || "manual";
            const mVal = col.percentageValue || 0;
            if (bSrc && bSrc !== "manual") {
              const ctx: SrcCtx = { totalVal, rate: itemRate, qty: displayQty, overrideRate: effectiveOverrideRate, overrideTotal: effectiveOverrideRate * displayQty, rowCalc: rowCalculated, customVals: rowVals };
              const baseValue = resolveSource(bSrc, ctx);
              const multiplierValue = mSrc === "manual" ? mVal : resolveSource(mSrc, ctx);
              val = applyOperator(baseValue, multiplierValue, op);
            } else {
              val = parseFloat(rowVals[col.name] || "0") || 0;
            }
            rowCalculated[col.name] = val;
            accumulator += val;
            rowVals[col.name] = val.toFixed(2);
          }
        });

        const nextVals = { 0: rowVals };
        setCustomColumns(prev => ({ ...prev, [item.id]: columns }));
        setCustomColumnValues(prev => ({ ...prev, [item.id]: nextVals }));
        return saveItemLayout(item.id, columns, nextVals);
      });

      await Promise.all(updates);

      // Persist snapshot to the version itself
      await apiFetch(`/api/boq-versions/${activeVersionId}/template-snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot }),
      });
      // Update local state to show highlights immediately
      if (activeVersion) {
        setBoqVersions(prev => prev.map(v => v.id === activeVersion.id ? { ...v, last_template_snapshot: snapshot } : v));
        setBomVersions(prev => prev.map(v => v.id === activeVersion.id ? { ...v, last_template_snapshot: snapshot } : v));
      }

      toast({ title: "Template Applied", description: `Applied "${template.name}" configuration to all products. Changes since this snapshot will be blue.` });
      setSelectedTemplateId("");
    } catch (e) {
      console.error("Apply template error:", e);
      toast({ title: "Error", description: "Failed to apply template", variant: "destructive" });
    }
  };

  // --- Copy BOQ Settings to Another Version -------------------------------
  // Copies the exact saved pricing/calculation settings (columns/formulas
  // such as percentage, margin, negotiation, discounts, markups, override
  // rate/type, grand total column, hidden columns) from a chosen source BOQ
  // version onto the currently selected BOQ version, item-for-item.
  // IMPORTANT: values are copied verbatim from the source — nothing is
  // recalculated, reset, or defaulted. Item identity (qty, unit, rate,
  // description, product) on the target version is left untouched; only the
  // settings fields are overwritten.
  const handleCopyBoqSettings = async () => {
    if (!selectedBoqVersionId) {
      toast({ title: "Select a BOQ Version first", variant: "destructive" });
      return;
    }
    if (!copySettingsSourceVersionId) {
      toast({ title: "Select a source BOQ version to copy from", variant: "destructive" });
      return;
    }
    if (copySettingsSourceVersionId === selectedBoqVersionId) {
      toast({ title: "Choose a different source version", description: "The source and target BOQ versions must be different.", variant: "destructive" });
      return;
    }

    setIsCopyingSettings(true);
    try {
      const resp = await apiFetch(`/api/boq-items/version/${encodeURIComponent(copySettingsSourceVersionId)}`);
      if (!resp.ok) throw new Error("Failed to load source version items");
      const data = await resp.json();
      const sourceItems: any[] = data.items || [];

      const parseTd = (raw: any) => {
        if (!raw) return {};
        return typeof raw === "string" ? (JSON.parse(raw) || {}) : raw;
      };
      const productKey = (td: any) => String(td.product_name || td.name || "").trim().toLowerCase();

      // Index source items for lookup: by their own id (for direct lineage
      // via copied_from_item_id) and by product name (fallback match).
      const sourceById = new Map<string, any>();
      const sourceByName = new Map<string, any>();
      for (const s of sourceItems) {
        sourceById.set(s.id, s);
        const key = productKey(parseTd(s.table_data));
        if (key && !sourceByName.has(key)) sourceByName.set(key, s);
      }

      // The exact settings fields that constitute "BOQ settings" — every
      // other field on the target item's table_data is left as-is.
      const SETTINGS_FIELDS = [
        "finalize_columns",
        "finalize_column_values",
        "finalize_override_rate",
        "finalize_override_type",
        "finalize_grand_total_column",
        "finalize_hidden_predefined_cols",
        "finalize_hide_system_total",
      ] as const;

      let matchedCount = 0;
      let skippedCount = 0;

      const updates = boqItems.map(async (item: any) => {
        const sourceMatch =
          (item.copied_from_item_id && sourceById.get(item.copied_from_item_id)) ||
          sourceByName.get(productKey(parseTd(item.table_data)));

        if (!sourceMatch) {
          skippedCount += 1;
          return;
        }

        const sourceTd = parseTd(sourceMatch.table_data);
        const targetTd = parseTd(item.table_data);

        const mergedTd = { ...targetTd };
        for (const field of SETTINGS_FIELDS) {
          // Copy verbatim (exact deep copy via JSON round-trip) — no
          // recalculation, so the values are identical to the source.
          mergedTd[field] = sourceTd[field] !== undefined
            ? JSON.parse(JSON.stringify(sourceTd[field]))
            : targetTd[field];
        }

        matchedCount += 1;
        await apiFetch(`/api/boq-items/${item.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ table_data: mergedTd }),
        });
      });

      await Promise.all(updates);

      // Reload so the on-screen columns/values/overrides reflect the copied
      // settings exactly as they were saved on the source version.
      await loadBoqItemsAndEdits(selectedBoqVersionId);

      const sourceVer = boqVersions.find(v => v.id === copySettingsSourceVersionId);
      toast({
        title: "Settings Copied",
        description: `Copied settings from BOQ C${sourceVer?.version_number ?? "?"} to ${matchedCount} item(s).${skippedCount ? ` ${skippedCount} item(s) had no match and were left unchanged.` : ""}`,
      });
      setIsCopySettingsDialogOpen(false);
      setCopySettingsSourceVersionId("");
    } catch (e) {
      console.error("Copy BOQ settings error:", e);
      toast({ title: "Error", description: "Failed to copy settings", variant: "destructive" });
    } finally {
      setIsCopyingSettings(false);
    }
  };

  const handleDownloadExcel = () => {
    if (isFinanceTeam && !isApprovedForDownload(activeVersion)) {
      toast({ title: "Not Approved", description: "You cannot download the Excel until it has been submitted and approved.", variant: "destructive" });
      return;
    }

    if (!selectedProjectId || filteredBoqItems.length === 0) {
      toast({ title: "Info", description: `No ${activeVersion?.type === 'boq' ? 'BOQ' : 'BOM'} items to download`, variant: "default" });
      return;
    }

    // Identify ALL potential columns first to populate selection list in correct visual order
    const potentialCols = [
      "S.No",
      "Product / Material",
      "Description / Location",
      "HSN",
      "SAC",
      "Unit",
      "Qty",
      "Rate / Unit",
      "Total Value (₹)",
      "Override Rate",
      "Override Total",
      ...allCols.map(c => c.name)
    ];

    const defaultSelection = potentialCols.filter(c => {
      const standardColsUntilQty = ["S.No", "Product / Material", "Description / Location", "HSN", "SAC", "Unit", "Qty"];
      if (standardColsUntilQty.includes(c)) return true;
      if (c === "Supply Rate" || c === "Supply Amount") return true;
      return false;
    });

    // Load persisted selection from localStorage; fall back to defaults
    try {
      const saved = localStorage.getItem('finalize_excel_export_cols');
      if (saved) {
        const parsed: string[] = JSON.parse(saved);
        // Filter to only cols that are currently valid
        const valid = parsed.filter(c => potentialCols.includes(c));
        setSelectedExportCols(valid.length > 0 ? valid : defaultSelection);
      } else {
        setSelectedExportCols(defaultSelection);
      }
    } catch {
      setSelectedExportCols(defaultSelection);
    }
    setIsExportDialogOpen(true);
  };

  const performExcelExport = () => {
    try {
      if (selectedExportCols.length === 0) {
        toast({ title: "Warning", description: "Please select at least one column" });
        return;
      }

      const sheetData: any[] = [];

      // Add Project Information Headers
      sheetData.push(["PROJECT:", selectedProject?.name || "-"]);
      sheetData.push(["CLIENT:", selectedProject?.client || "-"]);
      if (activeVersion) {
        sheetData.push(["VERSION:", `V${activeVersion.version_number} (${activeVersion.type === 'bom' ? 'BOQ' : 'BOM'})`]);
      }
      sheetData.push(["DATE:", new Date().toLocaleDateString()]);
      sheetData.push([]); // Spacer row

      const headers = selectedExportCols.map(colName => colName);
      sheetData.push(headers);

      filteredBoqItems.forEach((boqItem, boqIdx) => {
        let tableData = boqItem.table_data || {};
        if (typeof tableData === "string") try { tableData = JSON.parse(tableData); } catch { tableData = {}; }

        const currentStep11Items: Step11Item[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
        const derivedProductName = tableData.product_name || boqItem.estimator || "—";
        const productName = (derivedProductName === "Manual Product" || derivedProductName === "Manual" || boqItem.estimator === "manual_product" || boqItem.estimator === "Manual")
          ? (currentStep11Items[0]?.title || currentStep11Items[0]?.description || derivedProductName)
          : derivedProductName;
        const category = tableData.category || "";

        const isLumpSum = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls';
        const displayQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));

        // Totals — same calc as row render
        let _exTotal = 0;
        let _exRate = 0;
        // Items converted to Lump Sum always use the step11 breakup total, never a
        // leftover targetRequiredQty/materialLines from before the conversion — see
        // isLumpSum guard note below.
        if (tableData.targetRequiredQty !== undefined && tableData.targetRequiredQty !== null) {
          if (tableData.materialLines) {
            const _res = computeBoqLsAware(tableData.configBasis, tableData.materialLines, tableData.targetRequiredQty);
            const _manTot = currentStep11Items.filter((it: any) => it.manual).reduce((s: number, it: any) =>
              s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
            _exTotal = _res.grandTotal + _manTot;
          } else {
            _exTotal = currentStep11Items.reduce((s: number, it: any) =>
              s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
          }
          _exRate = tableData.targetRequiredQty > 0 ? _exTotal / tableData.targetRequiredQty : _exTotal;
        } else {
          _exTotal = currentStep11Items.reduce((s: number, it: any) =>
            s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
          _exRate = (currentStep11Items[0]?.qty ?? 0) > 0 ? _exTotal / (currentStep11Items[0]?.qty || 1) : _exTotal;
        }
        const isLumpSumExRow = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls';
        if (isLumpSumExRow && tableData.ls_frozen_total !== undefined) { _exTotal = Number(tableData.ls_frozen_total); }
        let rateSqft = isLumpSumExRow ? _exTotal : _exRate;

        // ── Fixed-rate / standard-rate override (mirrors getItemMetrics) ──
        if (tableData.use_standard_rate && tableData.materialLines) {
          try {
            const baseQty = Number(tableData.configBasis?.baseRequiredQty || 1);
            const resBase = computeBoq(
              { ...tableData.configBasis, wastagePctDefault: 0 },
              tableData.materialLines.map((l: any) => ({ ...l, applyWastage: false })),
              baseQty
            );
            // CHANGED: use the BOM's saved total_cost for Fixed Rate items so BOQ matches BOM
            const savedTotalCost = Number(tableData.total_cost ?? tableData.configBasis?.total_cost ?? 0);
            rateSqft = savedTotalCost > 0 ? savedTotalCost / baseQty : resBase.grandTotal / baseQty;
          } catch { }
        } else if (tableData.use_fixed_rate) {
          rateSqft = Number(tableData.fixed_rate || 0);
        }

        const totalVal = rateSqft * displayQty;

        const manualDesc = productDescriptions[boqItem.id] ?? (
          tableData.subcategory || currentStep11Items[0]?.description || category || ""
        );

        const rowValues: { [colName: string]: any } = {};
        const rowCalculatedValues: { [colName: string]: number } = {};

        // Calculate effective override rate based on type
        const overrideType = overrideTypes[boqItem.id] ?? globalOverrideType ?? "value";
        const overrideInputVal = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
        let effectiveOverrideRate = 0;
        if (overrideType === "percentage") {
          effectiveOverrideRate = rateSqft * overrideInputVal / 100;
        } else {
          effectiveOverrideRate = overrideInputVal;
        }

        const overrideMarkupVal = effectiveOverrideRate * displayQty;
        // % mode: adds markup on top. ₹ mode: replaces rate entirely.
        const overrideTotalVal = overrideInputVal !== 0
          ? (overrideType === "percentage" ? (totalVal + overrideMarkupVal) : overrideMarkupVal)
          : totalVal;
        let currentRunningTotal = overrideTotalVal;
        let accumulator = 0;

        const allPotentialColsInOrder = [
          "S.No",
          "Product / Material",
          "Description / Location",
          "HSN",
          "SAC",
          "Unit",
          "Qty",
          "Rate / Unit",
          "Total Value (₹)",
          "Override Rate",
          "Override Total",
          ...allCols.map(c => c.name)
        ];

        allPotentialColsInOrder.forEach(colName => {
          if (colName === "S.No") rowValues[colName] = boqIdx + 1;
          else if (colName === "Product / Material") rowValues[colName] = productName;
          else if (colName === "Description / Location") rowValues[colName] = manualDesc;
          else if (colName === "HSN") rowValues[colName] = tableData.hsn_code || (tableData.hsn_sac_type === 'hsn' ? tableData.hsn_sac_code : "") || ((!tableData.hsn_sac_type || String(tableData.hsn_sac_type).toLowerCase() === 'hsn') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—";
          else if (colName === "SAC") rowValues[colName] = tableData.sac_code || (tableData.hsn_sac_type === 'sac' ? tableData.hsn_sac_code : "") || ((String(tableData.hsn_sac_type).toLowerCase() === 'sac') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—";
          else if (colName === "Rate / Unit") rowValues[colName] = roundOff ? Math.round(rateSqft) : Number(rateSqft.toFixed(2));
          else if (colName === "Unit") {
            const defaultUnit = isLumpSum ? "LS" : ((tableData.materialLines && tableData.targetRequiredQty !== undefined)
              ? (tableData.configBasis?.requiredUnitType || tableData.unit || "Sqft")
              : (currentStep11Items[0]?.unit || tableData.unit || "nos"));
            rowValues[colName] = productUnits[boqItem.id] ?? defaultUnit;
          }
          else if (colName === "Qty") rowValues[colName] = roundOff ? Math.round(displayQty) : Number(displayQty.toFixed(2));
          else if (colName === "Total Value (₹)") rowValues[colName] = roundOff ? Math.round(totalVal) : Number(totalVal.toFixed(2));
          else if (colName === "Override Rate") rowValues[colName] = roundOff ? Math.round(overrideInputVal) : Number(overrideInputVal.toFixed(2));
          else if (colName === "Override Total") rowValues[colName] = roundOff ? Math.round(overrideTotalVal) : Number(overrideTotalVal.toFixed(2));
          else {
            const currentCol = allCols.find(c => c.name === colName);
            if (!currentCol) {
              rowValues[colName] = 0;
              return;
            }

            if (currentCol.isTotal) {
              currentRunningTotal += accumulator;
              accumulator = 0;
              rowCalculatedValues[colName] = roundOff ? Math.round(currentRunningTotal) : currentRunningTotal;
              rowValues[colName] = roundOff ? Math.round(currentRunningTotal) : Number(currentRunningTotal.toFixed(2));
            } else {
              const itemColList = customColumns[boqItem.id] || [];
              const itemCol = itemColList.find((c: any) => c.name === colName) || currentCol;
              const baseSource = (itemCol as any).baseSource;
              const currentBaseSource = baseSource || "Total Value (₹)";
              const isCalculated = currentBaseSource && currentBaseSource !== "manual";
              let valNum = 0;

              if (isCalculated) {
                const multiplierSource = (itemCol as any).multiplierSource || "manual";
                const manualMultiplier = (itemCol as any).percentageValue || 0;
                const operator = (itemCol as any).operator || "%";
                const oRateRaw = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
                const itemOverrideType = overrideTypes[boqItem.id] ?? globalOverrideType ?? "value";
                const effectiveOverrideRate = itemOverrideType === "percentage" ? (rateSqft * oRateRaw / 100) : oRateRaw;
                const _ctx: SrcCtx = {
                  totalVal, rate: rateSqft, qty: displayQty,
                  overrideRate: effectiveOverrideRate, overrideTotal: overrideTotalVal,
                  rowCalc: rowCalculatedValues, customVals: customColumnValues[boqItem.id]?.[0] || {},
                };
                const baseVal = resolveSource(currentBaseSource, _ctx);
                const multiplierVal = multiplierSource === "manual" ? manualMultiplier : resolveSource(multiplierSource, _ctx);
                valNum = applyOperator(baseVal, multiplierVal, operator);
              } else {
                valNum = parseFloat(customColumnValues[boqItem.id]?.[0]?.[colName] || "0") || 0;
              }

              rowCalculatedValues[colName] = roundOff ? Math.round(valNum) : valNum;
              accumulator += valNum;
              rowValues[colName] = roundOff ? Math.round(valNum) : Number(valNum.toFixed(2));
            }
          }
        });

        const row: any[] = [];
        selectedExportCols.forEach(colName => {
          row.push(rowValues[colName] ?? "");
        });
        sheetData.push(row);
      });
      const itemRows = sheetData.splice(sheetData.length - filteredBoqItems.length);
      sheetData.push(...mergeTableRows(itemRows, filteredBoqItems, selectedExportCols).rows);

      if (includeGrandTotal) {
        const footerRow: any[] = Array(selectedExportCols.length).fill("");
        selectedExportCols.forEach((colName, idx) => {
          if (colName === "Product / Material") footerRow[idx] = "GRAND TOTAL";
          else if (colName === "Total Value (₹)") {
            footerRow[idx] = hideSystemTotalFooter ? "" : (roundOff ? Math.round(calculatedColumnTotals.totalValueSum) : Number(calculatedColumnTotals.totalValueSum.toFixed(2)));
          } else if (colName === "Rate / Unit") {
            footerRow[idx] = roundOff ? Math.round(calculatedColumnTotals.totalRateSum) : Number(calculatedColumnTotals.totalRateSum.toFixed(2));
          } else if (colName === "Override Total") {
            footerRow[idx] = roundOff ? Math.round(calculatedColumnTotals.overrideTotalSum) : Number(calculatedColumnTotals.overrideTotalSum.toFixed(2));
          } else if (colName === "Qty" || colName === "Description / Location" || colName === "HSN" || colName === "SAC" || colName === "Unit" || colName === "Override Rate") {
            footerRow[idx] = "";
          } else if (allCols.some(c => c.name === colName)) {
            const colIdx = allCols.findIndex(c => c.name === colName);
            const col = allCols[colIdx];
            footerRow[idx] = col.hideTotal ? "" : (roundOff ? Math.round(calculatedColumnTotals.totals[colIdx]) : Number(calculatedColumnTotals.totals[colIdx].toFixed(2)));
          }
        });
        sheetData.push(footerRow);

        if (discountState.active && includeDiscountInExport) {
          const gtName = grandTotalColumn === "Total Value (₹)" ? "Total Value (₹)" : grandTotalColumn;
          let gtIdx = selectedExportCols.indexOf(gtName);
          if (gtIdx === -1) gtIdx = selectedExportCols.length - 1;
          const pIdx = Math.max(0, selectedExportCols.indexOf("Product / Material"));
          const dLabel = discountType === "percent" ? `DISCOUNT (${Number(discountInput)}%)` : "DISCOUNT";
          const discRow: any[] = Array(selectedExportCols.length).fill("");
          discRow[pIdx] = dLabel;
          discRow[gtIdx] = -(roundOff ? Math.round(discountAmount) : Number(discountAmount.toFixed(2)));
          const finalRow: any[] = Array(selectedExportCols.length).fill("");
          finalRow[pIdx] = "FINAL TOTAL (AFTER DISCOUNT)";
          finalRow[gtIdx] = roundOff ? Math.round(payableAfterDiscount) : Number(payableAfterDiscount.toFixed(2));
          sheetData.push(discRow);
          sheetData.push(finalRow);
        }
      }

      if (termsAndConditions && termsAndConditions.trim()) {
        sheetData.push([]); // Spacer
        sheetData.push([]); // Spacer

        const termsHeaderRow = Array(selectedExportCols.length).fill("");
        termsHeaderRow[0] = "Terms & Conditions:";
        sheetData.push(termsHeaderRow);

        const lines = termsAndConditions.split("\n");
        lines.forEach(line => {
          const lineRow = Array(selectedExportCols.length).fill("");
          lineRow[0] = line.trim();
          sheetData.push(lineRow);
        });
      }

      const ws = XLSX.utils.aoa_to_sheet(sheetData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "BOQ");

      // ── Apply per-column cell fill colours ──────────────────────────────────
      // Rules (by column name in selectedExportCols):
      //   • "Rate / Unit", "Total Value (₹)"  → light blue  (#D6EAF8)
      //   • "Override Rate" / "Override Total"         → light blue  (#D6EAF8)
      //   • Custom cols (GST, Finance, etc.) BEFORE any "Supply Rate" col → light orange (#FFF3E0)
      //   • Custom cols AT or AFTER a "Supply Rate" col → no fill (white)
      //   • All other predefined cols (S.No, Product, etc.) → no fill
      const LIGHT_BLUE_COLS_SET = new Set(["Rate / Unit", "Total Value (₹)", "Override Rate", "Override Total"]);

      // Index of the first column whose name (case-insensitive) is/contains "Supply Rate"
      const supplyRateColIdx = selectedExportCols.findIndex(
        c => c.toLowerCase().includes("supply rate")
      );

      const getColFillRgb = (colName: string, colPos: number): string | null => {
        if (LIGHT_BLUE_COLS_SET.has(colName)) return "D6EAF8"; // light blue
        const isCustomCol = allCols.some(c => c.name === colName);
        if (!isCustomCol) return null; // predefined col — no colour
        // Custom col: only colour if it comes BEFORE the Supply Rate col (or if no Supply Rate exists)
        if (supplyRateColIdx !== -1 && colPos >= supplyRateColIdx) return null;
        return "FFF3E0"; // light orange — custom calculated cols (GST, Finance, etc.)
      };

      const totalSheetRows = sheetData.length;
      for (let r = 0; r < totalSheetRows; r++) {
        selectedExportCols.forEach((colName, c) => {
          const rgb = getColFillRgb(colName, c);
          if (!rgb) return;
          const addr = XLSX.utils.encode_cell({ r, c });
          // Ensure the cell exists — use type "s" (string) so xlsx-js-style writes it
          if (!ws[addr]) ws[addr] = { t: "s", v: "" };
          // Apply fill style (xlsx-js-style format)
          ws[addr].s = {
            ...(ws[addr].s || {}),
            fill: {
              patternType: "solid",
              fgColor: { rgb },
            },
          };
        });
      }
      // ─────────────────────────────────────────────────────────────────────────

      const filename = `${selectedProject?.name || "BOQ"}_${activeVersion ? `V${activeVersion.version_number}` : "draft"}_BOQ.xlsx`;
      XLSX.writeFile(wb, filename, { cellStyles: true });

      setIsExportDialogOpen(false);
      toast({ title: "Success", description: `Downloaded ${filename}` });
    } catch (error) {
      console.error("Excel download failed:", error);
      toast({ title: "Error", description: "Failed to download Excel", variant: "destructive" });
    }
  };

  const handleDownloadPdfOpenDialog = () => {
    if (isFinanceTeam && !isApprovedForDownload(activeVersion)) {
      toast({ title: "Not Approved", description: "You cannot download the PDF until it has been submitted and approved.", variant: "destructive" });
      return;
    }

    if (!selectedProjectId || boqItems.length === 0) {
      toast({ title: "Info", description: `No ${activeVersion?.type === 'boq' ? 'BOQ' : 'BOM'} items to download`, variant: "default" });
      return;
    }

    const potentialPdfCols = [
      "S.No", "Product / Material", "Description", "HSN", "SAC",
      "Unit", "Qty", "Rate", "Total",
      "Override Rate", "Override Total",
      ...allCols.map(c => c.name)
    ];

    const defaultPdfSelection = potentialPdfCols.filter(c => {
      const standardPdfColsUntilQty = ["S.No", "Product / Material", "Description", "HSN", "SAC", "Unit", "Qty"];
      if (standardPdfColsUntilQty.includes(c)) return true;
      if (c === "Supply Rate" || c === "Supply Amount") return true;
      return false;
    });

    // Load persisted selection from localStorage; fall back to defaults
    try {
      const saved = localStorage.getItem('finalize_pdf_export_cols');
      if (saved) {
        const parsed: string[] = JSON.parse(saved);
        const valid = parsed.filter(c => potentialPdfCols.includes(c));
        setSelectedPdfExportCols(valid.length > 0 ? valid : defaultPdfSelection);
      } else {
        setSelectedPdfExportCols(defaultPdfSelection);
      }
    } catch {
      setSelectedPdfExportCols(defaultPdfSelection);
    }
    setIsPdfExportDialogOpen(true);
  };

  const handleDownloadPdf = async () => {
    if (!selectedProjectId || filteredBoqItems.length === 0) {
      toast({ title: "Info", description: `No ${activeVersion?.type === 'boq' ? 'BOQ' : 'BOM'} items to download`, variant: "default" });
      return;
    }

    try {
      // 2. Prepare Headers for PDF based on selection
      const headerMap: { [key: string]: string } = {
        "S.No": "S.No",
        "Product / Material": "Product / Material",
        "Description": "Description",
        "HSN": "HSN",
        "SAC": "SAC",
        "Rate": "Rate",
        "Unit": "Unit",
        "Qty": "Qty",
        "Total": "Total",
        "Override Rate": "O.Rate",
        "Override Total": "O.Total"
      };

      const headers = selectedPdfExportCols.map(colName => headerMap[colName] || colName);

      // 3. Prepare Body Rows
      const body: any[] = [];
      const rowImages: { [rowIndex: number]: string } = {};
      const productColIndex = selectedPdfExportCols.indexOf("Product / Material");

      filteredBoqItems.forEach((boqItem, boqIdx) => {
        let tableData = boqItem.table_data || {};
        if (typeof tableData === "string") try { tableData = JSON.parse(tableData); } catch { tableData = {}; }

        const currentStep11Items: Step11Item[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
        const derivedProductName = tableData.product_name || boqItem.estimator || "—";
        const productName = (derivedProductName === "Manual Product" || derivedProductName === "Manual" || boqItem.estimator === "manual_product" || boqItem.estimator === "Manual")
          ? (currentStep11Items[0]?.title || currentStep11Items[0]?.description || derivedProductName)
          : derivedProductName;
        const category = tableData.category || "";

        const parsedImageUrl = parseProductImage(tableData.image);
        if (parsedImageUrl) {
          rowImages[boqIdx] = parsedImageUrl;
        }

        const isLumpSum = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls';
        const displayQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));

        // Totals — same calc as row render
        let _total = 0;
        let _rateSqft = 0;
        // Items converted to Lump Sum always use the step11 breakup total, never a
        // leftover targetRequiredQty/materialLines from before the conversion.
        if (tableData.targetRequiredQty !== undefined && tableData.targetRequiredQty !== null) {
          if (tableData.materialLines) {
            const _result = computeBoqLsAware(tableData.configBasis, tableData.materialLines, tableData.targetRequiredQty);
            const _manualTotal = currentStep11Items.filter((it: any) => it.manual).reduce((s: number, it: any) =>
              s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
            _total = _result.grandTotal + _manualTotal;
          } else {
            _total = currentStep11Items.reduce((s: number, it: any) =>
              s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
          }
          _rateSqft = tableData.targetRequiredQty > 0 ? _total / tableData.targetRequiredQty : _total;
        } else {
          _total = currentStep11Items.reduce((s: number, it: any) =>
            s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
          _rateSqft = (currentStep11Items[0]?.qty ?? 0) > 0 ? _total / (currentStep11Items[0]?.qty || 1) : _total;
        }
        const isLumpSumPdfRow = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls';
        if (isLumpSumPdfRow && tableData.ls_frozen_total !== undefined) { _total = Number(tableData.ls_frozen_total); }
        let rateSqft = isLumpSumPdfRow ? _total : _rateSqft;

        // ── Fixed-rate / standard-rate override (mirrors getItemMetrics) ──
        if (tableData.use_standard_rate && tableData.materialLines) {
          try {
            const baseQty = Number(tableData.configBasis?.baseRequiredQty || 1);
            const resBase = computeBoq(
              { ...tableData.configBasis, wastagePctDefault: 0 },
              tableData.materialLines.map((l: any) => ({ ...l, applyWastage: false })),
              baseQty
            );
            // CHANGED: use the BOM's saved total_cost for Fixed Rate items so BOQ matches BOM
            const savedTotalCost = Number(tableData.total_cost ?? tableData.configBasis?.total_cost ?? 0);
            rateSqft = savedTotalCost > 0 ? savedTotalCost / baseQty : resBase.grandTotal / baseQty;
          } catch { }
        } else if (tableData.use_fixed_rate) {
          rateSqft = Number(tableData.fixed_rate || 0);
        }

        const totalVal = rateSqft * displayQty;

        const manualDesc = productDescriptions[boqItem.id] ?? (
          tableData.subcategory || currentStep11Items[0]?.description || category || ""
        );

        const customVals: string[] = [];

        // Calculate effective override rate based on type
        const overrideType = overrideTypes[boqItem.id] ?? globalOverrideType ?? "value";
        const overrideInputVal = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
        let effectiveOverrideRate = 0;
        if (overrideType === "percentage") {
          effectiveOverrideRate = rateSqft * overrideInputVal / 100;
        } else {
          effectiveOverrideRate = overrideInputVal;
        }

        const overrideMarkupValPdf = effectiveOverrideRate * displayQty;
        // % mode: adds markup on top. ₹ mode: replaces rate entirely.
        const overrideTotalVal = overrideInputVal !== 0
          ? (overrideType === "percentage" ? (totalVal + overrideMarkupValPdf) : overrideMarkupValPdf)
          : totalVal;
        let runningTotal = overrideTotalVal;
        let accumulator = 0;
        const rowCalculatedValues: { [colName: string]: number } = {};

        allCols.forEach(col => {
          const itemCol = (customColumns[boqItem.id] || []).find(c => c.name === col.name) || col;
          if (col.isTotal) {
            runningTotal += accumulator;
            accumulator = 0;
            rowCalculatedValues[col.name] = roundOff ? Math.round(runningTotal) : runningTotal;
            customVals.push(roundOff ? Math.round(runningTotal).toString() : runningTotal.toFixed(2));
          } else {
            let val = 0;
            const baseSource = (itemCol as any).baseSource;
            const currentBaseSource = baseSource || "Total Value (₹)";
            const operator = (itemCol as any).operator || "%";
            const multiplierSource = (itemCol as any).multiplierSource || "manual";
            const manualMultiplier = (itemCol as any).percentageValue || 0;

            if (currentBaseSource && currentBaseSource !== "manual") {
              const _ctx: SrcCtx = {
                totalVal, rate: rateSqft, qty: displayQty,
                overrideRate: effectiveOverrideRate, overrideTotal: overrideTotalVal,
                rowCalc: rowCalculatedValues, customVals: customColumnValues[boqItem.id]?.[0] || {},
              };
              const bVal = resolveSource(currentBaseSource, _ctx);
              const mVal = multiplierSource === "manual" ? manualMultiplier : resolveSource(multiplierSource, _ctx);
              val = applyOperator(bVal, mVal, operator);
            } else {
              val = parseFloat(customColumnValues[boqItem.id]?.[0]?.[col.name] || "0") || 0;
            }
            rowCalculatedValues[col.name] = roundOff ? Math.round(val) : val;
            accumulator += val;
            customVals.push(roundOff ? Math.round(val).toString() : val.toFixed(2));
          }
        });

        const row: any[] = [];
        if (selectedPdfExportCols.includes("S.No")) row.push((boqIdx + 1).toString());
        if (selectedPdfExportCols.includes("Product / Material")) row.push(productName);
        if (selectedPdfExportCols.includes("Description")) row.push(manualDesc);
        if (selectedPdfExportCols.includes("HSN")) row.push(tableData.hsn_code || (tableData.hsn_sac_type === 'hsn' ? tableData.hsn_sac_code : "") || ((!tableData.hsn_sac_type || String(tableData.hsn_sac_type).toLowerCase() === 'hsn') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—");
        if (selectedPdfExportCols.includes("SAC")) row.push(tableData.sac_code || (tableData.hsn_sac_type === 'sac' ? tableData.hsn_sac_code : "") || ((String(tableData.hsn_sac_type).toLowerCase() === 'sac') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—");
        if (selectedPdfExportCols.includes("Unit")) {
          const defaultUnit = isLumpSum ? "LS" : ((tableData.materialLines && tableData.targetRequiredQty !== undefined)
            ? (tableData.configBasis?.requiredUnitType || tableData.unit || "Sqft")
            : (currentStep11Items[0]?.unit || tableData.unit || "nos"));
          row.push(productUnits[boqItem.id] ?? defaultUnit);
        }
        if (selectedPdfExportCols.includes("Qty")) row.push(roundOff ? Math.round(displayQty).toString() : displayQty.toFixed(2));
        if (selectedPdfExportCols.includes("Rate")) row.push(roundOff ? Math.round(rateSqft).toString() : rateSqft.toFixed(2));
        if (selectedPdfExportCols.includes("Total")) row.push(roundOff ? Math.round(totalVal).toString() : totalVal.toFixed(2));
        if (selectedPdfExportCols.includes("Override Rate")) row.push(roundOff ? Math.round(overrideInputVal).toString() : overrideInputVal.toFixed(2));
        if (selectedPdfExportCols.includes("Override Total")) row.push(roundOff ? Math.round(overrideTotalVal).toString() : overrideTotalVal.toFixed(2));

        allCols.forEach((col, idx) => {
          if (selectedPdfExportCols.includes(col.name)) {
            row.push(customVals[idx]);
          }
        });

        body.push(row);
      });
      const pdfCols = ["S.No", "Product / Material", "Description", "HSN", "SAC", "Unit", "Qty", "Rate", "Total", "Override Rate", "Override Total", ...allCols.map(c => c.name)]
        .filter(name => selectedPdfExportCols.includes(name));
      const merged = mergeTableRows(body, filteredBoqItems, pdfCols);
      body.splice(0, body.length, ...merged.rows);
      const images = { ...rowImages };
      Object.keys(rowImages).forEach(k => delete rowImages[Number(k)]);
      merged.from.forEach((source, i) => { if (images[source]) rowImages[i] = images[source]; });

      const fmtNum = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 });

      const footerRow: any[] = [];
      if (selectedPdfExportCols.includes("S.No")) footerRow.push("");
      if (selectedPdfExportCols.includes("Product / Material")) footerRow.push("TOTAL");
      if (selectedPdfExportCols.includes("Description")) footerRow.push("");
      if (selectedPdfExportCols.includes("HSN")) footerRow.push("");
      if (selectedPdfExportCols.includes("SAC")) footerRow.push("");
      if (selectedPdfExportCols.includes("Unit")) footerRow.push("");
      if (selectedPdfExportCols.includes("Qty")) footerRow.push("");
      if (selectedPdfExportCols.includes("Rate")) footerRow.push(fmtNum(calculatedColumnTotals.totalRateSum));
      if (selectedPdfExportCols.includes("Total")) footerRow.push(hideSystemTotalFooter ? "" : fmtNum(calculatedColumnTotals.totalValueSum));
      if (selectedPdfExportCols.includes("Override Rate")) footerRow.push("");
      if (selectedPdfExportCols.includes("Override Total")) footerRow.push(fmtNum(calculatedColumnTotals.overrideTotalSum));

      allCols.forEach((col: any, idx) => {
        if (selectedPdfExportCols.includes(col.name)) {
          // Hide totals only for supply/install/labour RATE columns in PDF footer
          const lower = String(col.name || "").toLowerCase();
          const isRateCol = lower.includes("rate") && (lower.includes("supply") || lower.includes("labour") || lower.includes("install"));
          footerRow.push(col.hideTotal || isRateCol ? "" : fmtNum(calculatedColumnTotals.totals[idx] || 0));
        }
      });

      let grandTotalRow: any[] | null = null;
      if (includeGrandTotal) {
        grandTotalRow = Array(selectedPdfExportCols.length).fill("");
        const pIdx = selectedPdfExportCols.indexOf("Product / Material");
        if (pIdx !== -1) grandTotalRow[pIdx] = "GRAND TOTAL";

        let gtValIdx = -1;
        if (grandTotalColumn === "Total Value (₹)") gtValIdx = selectedPdfExportCols.indexOf("Total");
        else if (grandTotalColumn === "Override Total") gtValIdx = selectedPdfExportCols.indexOf("Override Total");
        else gtValIdx = selectedPdfExportCols.indexOf(grandTotalColumn);

        const gtStr = fmtNum(currentProjectValue);
        if (gtValIdx !== -1) {
          grandTotalRow[gtValIdx] = gtStr;
        } else {
          grandTotalRow[selectedPdfExportCols.length - 1] = gtStr;
        }
      }

      // Optional discount rows (only when a valid discount is applied)
      const discountPdfRows: any[][] = [];
      if (includeGrandTotal && grandTotalRow && discountState.active && includeDiscountInExport) {
        const pIdx = selectedPdfExportCols.indexOf("Product / Material");
        let gtIdx = grandTotalColumn === "Total Value (₹)" ? selectedPdfExportCols.indexOf("Total")
          : grandTotalColumn === "Override Total" ? selectedPdfExportCols.indexOf("Override Total")
            : selectedPdfExportCols.indexOf(grandTotalColumn);
        if (gtIdx === -1) gtIdx = selectedPdfExportCols.length - 1;
        const dRow: any[] = Array(selectedPdfExportCols.length).fill("");
        const fRow: any[] = Array(selectedPdfExportCols.length).fill("");
        dRow[pIdx === -1 ? 0 : pIdx] = discountType === "percent" ? `DISCOUNT (${Number(discountInput)}%)` : "DISCOUNT";
        dRow[gtIdx] = `- ${fmtNum(discountAmount)}`;
        fRow[pIdx === -1 ? 0 : pIdx] = "FINAL TOTAL (AFTER DISCOUNT)";
        fRow[gtIdx] = fmtNum(payableAfterDiscount);
        discountPdfRows.push(dRow, fRow);
      }

      // 4. Logo Fetching
      const logoPath = "/image.png";
      let logoDataUrl: string | null = null;
      try {
        const resp = await fetch(logoPath);
        const blob = await resp.blob();
        const reader = new FileReader();
        logoDataUrl = await new Promise<string | null>((resolve) => {
          reader.onloadend = () => resolve(reader.result as string);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        });
      } catch (e) {
        console.warn("Could not load logo for PDF header", e);
      }

      // Pre-fetch all product images as base64 data URLs (jsPDF requires data URLs, not raw URLs)
      const fetchedImages: { [rowIndex: number]: string } = {};
      await Promise.all(
        Object.entries(rowImages).map(async ([idxStr, url]) => {
          const idx = parseInt(idxStr);
          try {
            const resp = await fetch(url);
            if (!resp.ok) return;
            const blob = await resp.blob();
            const dataUrl = await new Promise<string | null>((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(reader.result as string);
              reader.onerror = () => resolve(null);
              reader.readAsDataURL(blob);
            });
            if (dataUrl) fetchedImages[idx] = dataUrl;
          } catch (e) {
            console.warn(`Failed to pre-fetch product image for row ${idx}:`, e);
          }
        })
      );

      // 5. PDF Generation
      const doc = new jsPDF({ orientation: "landscape" });
      const pageWidth = doc.internal.pageSize.getWidth();
      const marginX = 10;
      const headerBoxY = 8;
      const headerBoxH = 28;

      // Draw header box — 3 sides only (no bottom), table top border acts as shared edge
      doc.setDrawColor(0, 0, 0);
      doc.setLineWidth(0.5);
      const boxRight = pageWidth - marginX;
      const boxBottom = headerBoxY + headerBoxH;
      // Top line
      doc.line(marginX, headerBoxY, boxRight, headerBoxY);
      // Left line
      doc.line(marginX, headerBoxY, marginX, boxBottom);
      // Right line
      doc.line(boxRight, headerBoxY, boxRight, boxBottom);

      // Logo inside box (left side)
      if (logoDataUrl) {
        const imgProps: any = doc.getImageProperties(logoDataUrl);
        const imgH = 22;
        const imgW = (imgProps.width / imgProps.height) * imgH;
        doc.addImage(logoDataUrl, "PNG", marginX + 2, headerBoxY + 3, imgW, imgH);
      }

      // Centered title inside box
      doc.setFontSize(15);
      doc.setFont("helvetica", "bold");
      doc.text("CONCEPT TRUNK INTERIORS", pageWidth / 2, headerBoxY + (includePdfCompanyAddress ? 11 : 13), { align: "center" });

      // Company address, GSTN & PAN — centered below the title (optional, per export dialog checkbox)
      if (includePdfCompanyAddress) {
        doc.setFontSize(8);
        doc.setFont("helvetica", "normal");
        doc.text("No. 12/36, Indira Gandhi Street, Medavakkam, Chennai \u2013 600100", pageWidth / 2, headerBoxY + 17, { align: "center" });
        doc.setFont("helvetica", "bold");
        doc.text("GSTN: 33ASOPS5560M1Z1   |   PAN: ASOPS5560M", pageWidth / 2, headerBoxY + 22, { align: "center" });
      }

      // Project info on right inside box
      const metaX = pageWidth - marginX - 2;
      doc.setFontSize(8);
      doc.setFont("helvetica", "bold");
      const projNameStr = selectedProject?.name || "BOM";
      doc.text(`Project: ${projNameStr}`, metaX, headerBoxY + 7, { align: "right" });
      doc.setFont("helvetica", "normal");
      doc.text(`Client: ${selectedProject?.client || "-"}`, metaX, headerBoxY + 13, { align: "right" });
      doc.text(`Date: ${new Date().toLocaleDateString()}`, metaX, headerBoxY + 19, { align: "right" });
      if (activeVersion) {
        doc.setFont("helvetica", "bold");
        doc.text(`Version: V${activeVersion.version_number}`, metaX, headerBoxY + 25, { align: "right" });
        doc.setFont("helvetica", "normal");
      }

      const colStyles: any = {};
      selectedPdfExportCols.forEach((col, i) => {
        if (["Rate", "Total", "Override Rate", "Override Total", ...allCols.map(c => c.name)].includes(col)) {
          colStyles[i] = { halign: 'right' };
        } else if (col === "S.No" || col === "Qty" || col === "Unit" || col === "HSN" || col === "SAC") {
          colStyles[i] = { halign: 'center' };
        }
      });
      if (selectedPdfExportCols.includes("S.No")) {
        const snoIdx = selectedPdfExportCols.indexOf("S.No");
        colStyles[snoIdx] = { ...colStyles[snoIdx], cellWidth: 10 };
      }

      const numCols = selectedPdfExportCols.length;
      // Dynamically shrink font as columns grow - much more generous now
      const dynFontSize = numCols <= 6 ? 10 : numCols <= 10 ? 9 : numCols <= 14 ? 8 : numCols <= 20 ? 7 : 6;

      // Available width for the table
      const tableAvailW = pageWidth - 20; // margin 10 each side

      // Per-column suggested widths (mm)
      const colBaseWidths: Record<string, number> = {
        "S.No": 12,
        "Product / Material": 55,
        "Description": 45,
        "HSN": 15,
        "SAC": 15,
        "Unit": 12,
        "Qty": 12,
        "Rate": 20,
        "Total": 22,
        "Override Rate": 20,
        "Override Total": 22,
      };

      const totalBaseW = selectedPdfExportCols.reduce((sum, col) => {
        return sum + (colBaseWidths[col] ?? 20);
      }, 0);

      // If we have room, we don't need to scale down. If we are over, scale precisely.
      const scale = totalBaseW > tableAvailW ? tableAvailW / totalBaseW : 1;

      const dynColStyles: any = {};
      selectedPdfExportCols.forEach((col, i) => {
        const calculatedW = (colBaseWidths[col] ?? 20) * scale;

        let halign: 'left' | 'center' | 'right' = 'left';
        if (["Rate", "Total", "Override Rate", "Override Total", ...allCols.map(c => c.name)].includes(col)) {
          halign = 'right';
        } else if (["S.No", "Qty", "Unit", "HSN", "SAC"].includes(col)) {
          halign = 'center';
        }

        dynColStyles[i] = {
          cellWidth: totalBaseW > tableAvailW ? calculatedW : 'auto',
          halign
        };

        // Always keep S.No narrow (but wide enough for "S.No" on one line) if it exists
        if (col === "S.No") {
          dynColStyles[i].cellWidth = 12;
        }
      });

      // @ts-ignore - autotable types
      autoTable(doc, {
        head: [headers],
        body: body,
        startY: headerBoxY + headerBoxH, // attach directly to header box
        margin: { left: 10, right: 10 },
        tableWidth: tableAvailW,
        styles: {
          fontSize: dynFontSize,
          lineColor: [0, 0, 0],
          lineWidth: 0.3,
          overflow: 'linebreak',
          cellPadding: 1.5,
        },
        headStyles: {
          fillColor: [40, 40, 40],
          textColor: [255, 255, 255],
          fontStyle: "bold",
          lineColor: [0, 0, 0],
          lineWidth: 0.4,
          fontSize: dynFontSize,
        },
        bodyStyles: {
          lineColor: [0, 0, 0],
          lineWidth: 0.3,
          minCellHeight: 6,
        },
        theme: "grid",
        showFoot: 'lastPage',
        foot: grandTotalRow ? [footerRow, grandTotalRow, ...discountPdfRows] : [footerRow],
        footStyles: {
          fillColor: [220, 220, 220],
          textColor: [0, 0, 0],
          fontStyle: "bold",
          fontSize: dynFontSize,
          lineColor: [0, 0, 0],
          lineWidth: 0.4,
        },
        columnStyles: dynColStyles,
        tableLineColor: [0, 0, 0],
        tableLineWidth: 0.5,
        didParseCell: (data: any) => {
          if (data.section === 'head') {
            data.cell.styles.halign = 'center';
            data.cell.styles.valign = 'middle';
          }
          if (data.section === 'body' && data.column.index === productColIndex && rowImages[data.row.index]) {
            data.cell.styles.minCellHeight = 27; // At least 25mm + 2mm margin
            data.cell.styles.cellPadding = { top: 1.5, right: 1.5, bottom: 1.5, left: 30 }; // 25mm + 5mm gap
          }
        },
        didDrawCell: (data: any) => {
          if (data.section === 'body' && data.column.index === productColIndex && fetchedImages[data.row.index]) {
            try {
              const base64Img = fetchedImages[data.row.index];
              const format = base64Img.startsWith('data:image/png') ? "PNG" : "JPEG";
              const imgSize = Math.min(18, (data.cell.height || 18) - 2);
              doc.addImage(base64Img, format, data.cell.x + 2, data.cell.y + 1, imgSize, imgSize);
            } catch (e) {
              console.warn("Failed to add image to PDF cell", e);
            }
          }
        }
      });

      // 6. Terms and Conditions
      if (termsAndConditions && termsAndConditions.trim()) {
        const finalY = (doc as any).lastAutoTable.finalY + 10;
        doc.setFontSize(10);
        doc.setFont("helvetica", "bold");
        doc.text("Terms & Conditions:", 10, finalY);
        doc.setFontSize(9);
        doc.setFont("helvetica", "normal");
        const lines = doc.splitTextToSize(termsAndConditions, pageWidth - 20);
        doc.text(lines, 10, finalY + 6);
      }

      const filename = `${projNameStr}_${activeVersion ? `V${activeVersion.version_number}` : "draft"}_BOQ.pdf`;
      doc.save(filename);
      toast({ title: "Success", description: `Downloaded ${filename}` });
    } catch (err) {
      console.error("Failed to generate PDF", err);
      toast({ title: "Error", description: "Failed to generate PDF", variant: "destructive" });
    }
  };

  const selectedProject = projects.find((p) => p.id === selectedProjectId);
  const isVersionSubmitted = !!activeVersion && (
    activeVersion.type === 'bom'
      ? bomFinalizeLocked
      : (activeVersion.is_locked || ["submitted", "pending_approval", "edit_requested"].includes(activeVersion.status))
  );

  // Check for any pending rate amendments across all BOQ items
  const hasPendingRateAmendments = React.useMemo(() => {
    return boqItems.some((bi: any) => {
      let td = bi.table_data || {};
      if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
      const lines = [...(Array.isArray(td.materialLines) ? td.materialLines : []), ...(Array.isArray(td.step11_items) ? td.step11_items : [])];
      return lines.some((line: any) => String(line.rate_amendment_status) === 'pending');
    });
  }, [boqItems]);

  // Budget (read-only) should come from the generated BOQ total (sum of displayed item amounts)
  const calculateGeneratedBudget = () => {
    return boqItems.reduce((acc: number, bi: BOMItem) => {
      let total = 0;
      let td = bi.table_data || {};
      if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
      const step11 = Array.isArray(td.step11_items) ? td.step11_items : [];

      if (td.materialLines && td.targetRequiredQty !== undefined) {
        try {
          total += computeBoqLsAware(td.configBasis, td.materialLines, td.targetRequiredQty).grandTotal;
        } catch { }
        // include manual step11 items (user-added)
        step11.filter((i: any) => i.manual).forEach((i: any, idx: number) => {
          const key = i.itemKey || `${bi.id}-manual-${i._s11Idx ?? idx}`;
          const qty = Number(getEditedValue(key, "qty", i.qty ?? 0)) || 0;
          const sr = Number(getEditedValue(key, "supply_rate", i.supply_rate ?? 0)) || 0;
          const ir = Number(getEditedValue(key, "install_rate", i.install_rate ?? 0)) || 0;
          const amt = Number(i.amount ?? (qty * (sr + ir))) || 0;
          total += amt;
        });
      } else {
        step11.forEach((it: any, idx: number) => {
          const key = it.itemKey || `${bi.id}-${idx}`;
          const qty = Number(getEditedValue(key, "qty", it.qty ?? 0)) || 0;
          const sr = Number(getEditedValue(key, "supply_rate", it.supply_rate ?? 0)) || 0;
          const ir = Number(getEditedValue(key, "install_rate", it.install_rate ?? 0)) || 0;
          const amt = Number(it.amount ?? (qty * (sr + ir))) || 0;
          total += amt;
        });
      }

      return acc + total;
    }, 0);
  };

  const generatedBudget = calculatedColumnTotals.totalValueSum;
  // Project Value is the total shown on this Finalize BOQ page
  const currentProjectValue = (() => {
    if (grandTotalColumn === "Total Value (₹)") return calculatedColumnTotals.totalValueSum;
    if (grandTotalColumn === "Override Total") return calculatedColumnTotals.overrideTotalSum;
    const idx = allCols.findIndex(c => c.name === grandTotalColumn);
    return idx >= 0 ? calculatedColumnTotals.totals[idx] : 0;
  })();
  const revenue = currentProjectValue - generatedBudget;

  // ── Optional, temporary discount (display-only layer over currentProjectValue) ──
  // Lives purely in local state: never saved, never synced, never fed back into
  // any item rate / qty / tax / total calculation, Save, PO or BOM logic.
  const discountState = (() => {
    const raw = discountInput.trim();
    if (raw === "") return { active: false, amount: 0, error: "" };
    const val = Number(raw);
    if (!isFinite(val) || val < 0) return { active: false, amount: 0, error: "Enter a valid positive number" };
    if (val === 0) return { active: false, amount: 0, error: "" };
    if (discountType === "percent") {
      if (val > 100) return { active: false, amount: 0, error: "Cannot exceed 100%" };
      return { active: true, amount: (currentProjectValue * val) / 100, error: "" };
    }
    if (val > currentProjectValue) return { active: false, amount: 0, error: "Exceeds total" };
    return { active: true, amount: val, error: "" };
  })();
  const discountAmount = discountState.amount;
  const payableAfterDiscount = currentProjectValue - discountAmount;
  // Persist discount (localStorage immediately + stored on the version's first item in the DB)
  useEffect(() => {
    const vId = activeVersionId;
    if (!vId || discountHydratedForRef.current !== vId) return;
    const type = discountType;
    const value = discountInput.trim();
    try {
      if (value === "") localStorage.removeItem(`boq-discount-${vId}`);
      else localStorage.setItem(`boq-discount-${vId}`, JSON.stringify({ type, value }));
    } catch { /* ignore */ }
    const first = boqItems[0];
    if (!first) return;
    let td: any = first.table_data || {};
    if (typeof td === "string") { try { td = JSON.parse(td); } catch { td = {}; } }
    const storedVal = td.finalize_discount_value ?? "";
    const storedType = td.finalize_discount_type ?? "percent";
    if (String(storedVal) === value && (value === "" || storedType === type)) return;
    const timer = setTimeout(async () => {
      try {
        const updatedTd = { ...td, finalize_discount_type: type, finalize_discount_value: value };
        const resp = await apiFetch(`/api/boq-items/${first.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ table_data: updatedTd }),
        });
        if (resp.ok) {
          setBoqItems(prev => prev.map(i => i.id === first.id ? { ...i, table_data: updatedTd } : i));
        }
      } catch (e) { console.warn("Discount save to server failed", e); }
    }, 600);
    return () => clearTimeout(timer);
  }, [discountType, discountInput, activeVersionId, boqItems]);
  const fmtMoney = (n: number) => `₹${(roundOff ? Math.round(n) : n).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}`;

  useEffect(() => {
    const activeId = activeVersionId;
    if (!activeId || loading) return;
    const profit = revenue;
    const margin = currentProjectValue !== 0 ? (profit / currentProjectValue) * 100 : 0;
    const timer = setTimeout(() => {
      apiFetch(`/api/boq-versions/${activeId}/sync-project-value`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_value: currentProjectValue,
          project_id: selectedProjectId,
          budget: generatedBudget,
          revenue: currentProjectValue,
          profit,
          margin,
        })
      }).catch(console.error);
    }, 1500);
    return () => clearTimeout(timer);
  }, [currentProjectValue, generatedBudget, revenue, activeVersionId, loading, selectedProjectId]);

  // --- Table Actions list for the redesigned dropdown. Each entry's onClick is the exact
  // same handler/logic that previously lived on its individual button — nothing here changes
  // business logic, calculations, or API calls; it only reorganizes how actions are presented. ---
  const tableActions: {
    id: string;
    label: string;
    icon: React.ReactNode;
    onClick: () => void;
    disabled?: boolean;
    destructive?: boolean;
  }[] = [
      {
        id: "filter-new-items",
        label: showNewItemsOnly ? "Show All Items" : `New Items (${newItemsCount})`,
        icon: <Filter className="w-3.5 h-3.5" />,
        // Nothing to filter on if no row has been newly synced (but always allow turning it off)
        disabled: !showNewItemsOnly && newItemsCount === 0,
        onClick: () => setShowNewItemsOnly(v => !v),
      },
      {
        id: "add-global-column",
        label: "Add Global Column",
        icon: <Plus className="w-3.5 h-3.5" />,
        onClick: async () => {
          const colName = window.prompt("Enter new column name (adds to all products):");
          if (!colName?.trim()) return;
          const isPct = window.confirm("Do you want to calculate percentage for this column?");
          const updates = boqItems.map(item => {
            const nextCols = [...(customColumns[item.id] || []), {
              name: colName.trim(),
              isTotal: false,
              isPercentage: isPct,
              percentageValue: 0,
              baseSource: isPct ? "Total Value (₹)" : "manual",
              operator: "%",
              multiplierSource: "manual"
            }];
            setCustomColumns(prev => ({ ...prev, [item.id]: nextCols }));
            return saveItemLayout(item.id, nextCols);
          });
          if (isPct) {
            setGlobalColSettings(prev => ({
              ...prev,
              [colName.trim()]: {
                baseValue: 0,
                percentageValue: 0,
                baseSource: "Total Value (₹)",
                operator: "%",
                multiplierSource: "manual"
              }
            }));
          }
          await Promise.all(updates);
          toast({ title: "Global Column Added", description: `"${colName}" added.` });
        },
      },
      {
        id: "full-screen",
        label: "Full Screen",
        icon: <Maximize2 className="w-3.5 h-3.5" />,
        onClick: () => setIsFullscreen(true),
      },
      {
        id: "add-global-total",
        label: "Add Global Total",
        icon: <Plus className="w-3.5 h-3.5" />,
        onClick: async () => {
          const colName = window.prompt("Enter Global Total column name:");
          if (!colName?.trim()) return;
          const updates = boqItems.map(item => {
            const nextCols = [...(customColumns[item.id] || []), { name: colName.trim(), isTotal: true }];
            setCustomColumns(prev => ({ ...prev, [item.id]: nextCols }));
            return saveItemLayout(item.id, nextCols);
          });
          await Promise.all(updates);
          toast({ title: "Global Total Added", description: `"${colName}" added.` });
        },
      },
      {
        id: "toggle-totals-row",
        label: showColumnTotals ? "Hide Totals Row" : "Show Totals Row",
        icon: showColumnTotals ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />,
        onClick: () => setShowColumnTotals(!showColumnTotals),
      },
      {
        id: "reset-all-visibility",
        label: "Restore (Reset All Visibility)",
        icon: <RefreshCw className="w-3.5 h-3.5" />,
        onClick: async () => {
          if (!confirm("Restoring all hidden totals, columns, and rows for all lines?")) return;
          setHideSystemTotalFooter(false);
          setHiddenPredefinedCols({});

          // Update local state immediately
          const updatedCustomCols: Record<string, any[]> = {};
          boqItems.forEach(item => {
            updatedCustomCols[item.id] = (customColumns[item.id] || []).map(c => ({ ...c, hideTotal: false, hideColumn: false }));
          });
          setCustomColumns(prev => ({ ...prev, ...updatedCustomCols }));

          // Update database - clear ALL visibility flags
          const updates = boqItems.map(item => {
            let td = item.table_data || {};
            if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
            const nextCols = (customColumns[item.id] || []).map(c => ({ ...c, hideTotal: false, hideColumn: false }));
            const updatedTd = {
              ...td,
              finalize_hide_row: false,
              finalize_columns: nextCols,
              finalize_hidden_predefined_cols: {},
              finalize_hide_system_total: false
            };
            return apiFetch(`/api/boq-items/${item.id}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ table_data: updatedTd }),
            });
          });
          await Promise.all(updates);

          // Update local boqItems state to reflect reset
          setBoqItems(prev => prev.map(item => {
            let td = item.table_data || {};
            if (typeof td === "string") try { td = JSON.parse(td); } catch { td = {}; }
            const nextCols = (customColumns[item.id] || []).map(c => ({ ...c, hideTotal: false, hideColumn: false }));
            return {
              ...item,
              table_data: {
                ...td,
                finalize_hide_row: false,
                finalize_columns: nextCols,
                finalize_hidden_predefined_cols: {},
                finalize_hide_system_total: false
              }
            };
          }));

          loadBoqItemsAndEdits(activeVersionId);
          toast({ title: "Visibility Restored", description: "All hidden rows, columns and totals are now visible." });
        },
      },
      {
        id: "hide-selected",
        label: `Hide Selected (${selectedProductIds.size})`,
        icon: <EyeOff className="w-3.5 h-3.5" />,
        disabled: selectedProductIds.size === 0,
        onClick: () => handleHideSelectedRows(true),
      },
      {
        id: "labour-only",
        label: `Labour Only (${selectedProductIds.size})`,
        icon: <Briefcase className="w-3.5 h-3.5" />,
        disabled: selectedProductIds.size === 0,
        onClick: handleLabourOnlyBulk,
      },
      {
        id: "supply-only",
        label: `Supply Only (${selectedProductIds.size})`,
        icon: <Package className="w-3.5 h-3.5" />,
        disabled: selectedProductIds.size === 0,
        onClick: handleSupplyOnlyBulk,
      },
      {
        id: "manage-columns",
        label: "Manage Columns",
        icon: <Eye className="w-3.5 h-3.5" />,
        onClick: () => setIsColumnManagerOpen(true),
      },
      {
        id: "save-all-layouts",
        label: "Save All Layouts",
        icon: <Save className="w-3.5 h-3.5" />,
        onClick: async () => {
          const updates = boqItems.map(item => saveItemLayout(item.id));
          await Promise.all(updates);
          toast({ title: "✅ Saved All", description: "Manual descriptions and layouts saved." });
        },
      },
      {
        id: "delete-selected",
        label: "Delete Selected",
        icon: <Trash2 className="w-3.5 h-3.5" />,
        disabled: selectedProductIds.size === 0,
        destructive: true,
        onClick: () => {
          openDeleteConfirm(`Delete ${selectedProductIds.size} selected products from this BOM?`, `${selectedProductIds.size} products`, async (action) => {
            try {
              const ids = Array.from(selectedProductIds);
              await Promise.all(ids.map(id => apiFetch(`/api/boq-items/${id}?action=${action}`, { method: "DELETE" })));
              setSelectedProductIds(new Set());
              // Reload all data from server to keep columns and state consistent
              loadBoqItemsAndEdits(activeVersionId);
              toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: `${ids.length} products removed successfully.` });
            } catch {
              toast({ title: "Error", description: "Failed to delete some products", variant: "destructive" });
            }
          });
        },
      },
    ];
  const filteredTableActions = tableActions.filter(a => a.label.toLowerCase().includes(tableActionsSearch.toLowerCase()));
  // --- end Table Actions list ---

  if (loading) {
    return (
      <Layout>
        <div className="space-y-3">
          <BoqTabBar active="boq" />
          <div className="text-center py-8">Loading projects...</div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="space-y-3">
        <BoqTabBar active="boq" />
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">Finalize BOQ</h1>
          {canSeeBoqApprovalsQuickList && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => { setBoqApprovalsQuickOpen(true); fetchBoqApprovalsQuickCount(); }}
                  aria-label="Approvals"
                  className="relative flex items-center justify-center h-8 w-8 rounded-full bg-gradient-to-r from-indigo-600 to-violet-600 text-white shadow-md shadow-indigo-500/25 hover:opacity-95 transition-all"
                >
                  <Users className="h-3.5 w-3.5" />
                  {boqApprovalsQuickCount > 0 && (
                    <span className="absolute -top-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-[9px] text-white font-bold border border-white">
                      {boqApprovalsQuickCount}
                    </span>
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Approvals</TooltipContent>
            </Tooltip>
          )}
        </div>

        {/* Project creation moved to dedicated Create Project page */}

        {/* Header Controls Section */}
        <Card className="border-none shadow-sm bg-slate-50/50">
          <CardContent className="p-2 space-y-2">
            {/* Filter by Status Row */}
            {/* Row 1: Project Filters */}
            <div className="flex items-center gap-3 p-1.5 bg-slate-50 rounded-lg border border-slate-200 w-full mb-2" ref={statusFilterRef}>
              <Label className="text-[10px] uppercase tracking-wider text-slate-500 font-bold ml-2 whitespace-nowrap">Project Filters:</Label>
              <div className="relative inline-block">
                <button
                  type="button"
                  onClick={() => setIsStatusFilterOpen(o => !o)}
                  aria-haspopup="listbox"
                  aria-expanded={isStatusFilterOpen}
                  className={cn(
                    "flex items-center gap-2 pl-3 pr-2.5 py-2 rounded-[14px] border text-[11px] font-bold uppercase tracking-wide transition-all duration-200",
                    "bg-white/80 backdrop-blur-md border-slate-200 text-slate-600 shadow-sm hover:shadow-md hover:border-blue-200 hover:text-blue-600",
                    isStatusFilterOpen && "border-blue-300 ring-2 ring-blue-100 text-blue-600 shadow-md"
                  )}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span>Project Filters</span>
                  <span className="flex items-center gap-1 ml-0.5 px-1.5 py-0.5 rounded-md bg-blue-50 text-blue-600 text-[9px] font-extrabold normal-case tracking-normal">
                    {projectStatusFilter === "all" ? "All" : getProjectStatusMeta(projectStatusFilter).label}
                  </span>
                  <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", isStatusFilterOpen && "rotate-180")} />
                </button>

                <div
                  role="listbox"
                  aria-label="Project status filters"
                  className={cn(
                    "absolute z-50 mt-2 w-72 origin-top-left rounded-[14px] border border-white/60",
                    "bg-white/90 backdrop-blur-xl shadow-2xl shadow-slate-300/50 ring-1 ring-black/5",
                    "transition-all duration-200 ease-out",
                    isStatusFilterOpen
                      ? "opacity-100 scale-100 translate-y-0 pointer-events-auto"
                      : "opacity-0 scale-95 -translate-y-1 pointer-events-none"
                  )}
                >
                  <div className="p-2 border-b border-slate-100">
                    <div className="relative">
                      <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 pointer-events-none" />
                      <input
                        type="text"
                        value={statusFilterSearch}
                        onChange={(e) => setStatusFilterSearch(e.target.value)}
                        placeholder="Search project status..."
                        aria-label="Search project status"
                        className="w-full pl-8 pr-7 py-1.5 text-[11px] rounded-lg border border-slate-200 bg-slate-50/70 focus:bg-white focus:border-blue-300 focus:ring-2 focus:ring-blue-100 outline-none transition-all"
                      />
                      {statusFilterSearch && (
                        <button
                          type="button"
                          onClick={() => setStatusFilterSearch("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-300 hover:text-slate-500 transition-colors"
                          aria-label="Clear search"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="max-h-64 overflow-y-auto p-1.5 space-y-0.5">
                    {"all".includes(statusFilterSearch.toLowerCase()) && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={projectStatusFilter === "all"}
                        onClick={() => { setProjectStatusFilter("all"); setIsStatusFilterOpen(false); }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors",
                          projectStatusFilter === "all" ? "bg-blue-50 text-blue-600" : "text-slate-600 hover:bg-slate-50"
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <span className="h-1.5 w-1.5 rounded-full bg-slate-400" />
                          All
                        </span>
                        {projectStatusFilter === "all" && <Check className="h-3.5 w-3.5" />}
                      </button>
                    )}

                    {PROJECT_STATUSES.filter(s => s.label.toLowerCase().includes(statusFilterSearch.toLowerCase())).map(s => (
                      <button
                        key={s.value}
                        type="button"
                        role="option"
                        aria-selected={projectStatusFilter === s.value}
                        onClick={() => { setProjectStatusFilter(s.value); setIsStatusFilterOpen(false); }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors",
                          projectStatusFilter === s.value ? "bg-blue-50 text-blue-600" : "text-slate-600 hover:bg-slate-50"
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <span className={cn("h-1.5 w-1.5 rounded-full", s.color.replace("100", "500").replace("200", "500").split(" ")[0])} />
                          {s.label}
                        </span>
                        {projectStatusFilter === s.value && <Check className="h-3.5 w-3.5" />}
                      </button>
                    ))}

                    {!"all".includes(statusFilterSearch.toLowerCase()) &&
                      PROJECT_STATUSES.filter(s => s.label.toLowerCase().includes(statusFilterSearch.toLowerCase())).length === 0 && (
                        <div className="px-2.5 py-4 text-center text-[10px] text-slate-400">No matching status</div>
                      )}
                  </div>
                </div>
              </div>
            </div>

            {/* Row 2: Selection & Version History */}
            <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
              {/* Container 1: Project */}
              <div className="flex flex-col space-y-1">
                <div className="flex items-center justify-between ml-1">
                  <Label className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Select Project</Label>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-5 text-[9px] px-1.5 text-blue-600 hover:text-blue-700 hover:bg-blue-50 font-bold uppercase tracking-tight"
                    onClick={() => setShowDisabledVersionsDialog(true)}
                  >
                    <EyeOff className="h-2.5 w-2.5 mr-1" /> Disabled Versions
                  </Button>
                </div>
                <Select
                  onValueChange={(v) => {
                    setSelectedProjectId(v || null);
                    setSelectedBomVersionId(null);
                    setSelectedBoqVersionId(null);
                  }}
                  value={selectedProjectId || ""}
                >
                  <SelectTrigger className="w-full bg-slate-50 border-slate-200 h-9 px-3 hover:bg-slate-100/50 transition-colors">
                    <SelectValue placeholder={projects.length === 0 ? "No projects" : "Choose from filtered list..."} />
                  </SelectTrigger>
                  <SelectContent className="max-h-[350px] overflow-hidden flex flex-col">
                    <div className="sticky top-0 z-10 bg-white p-2 border-b border-slate-100">
                      <div className="relative">
                        <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-slate-400" />
                        <Input
                          placeholder="Search projects..."
                          value={projectSearchTerm}
                          onChange={(e) => setProjectSearchTerm(e.target.value)}
                          onKeyDown={(e) => e.stopPropagation()}
                          className="pl-7 h-8 text-[11px] border-slate-200 bg-slate-50 focus:bg-white transition-colors w-full"
                        />
                      </div>
                    </div>
                    <div className="overflow-y-auto max-h-[250px]">
                      {filteredProjects.map((p) => {
                        const sm = getProjectStatusMeta(p.project_status);
                        return (
                          <SelectItem value={p.id} key={p.id}>
                            <span className="flex items-center gap-2">
                              {p.name}
                              <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${sm.color}`}>{sm.label}</span>
                            </span>
                          </SelectItem>
                        );
                      })}
                    </div>
                  </SelectContent>
                </Select>
              </div>

              {selectedProjectId && (
                <>
                  {/* Container 2: BOM Version */}
                  <div className="flex-[1] min-w-[180px] space-y-1">
                    <Label className="text-[10px] uppercase tracking-wider text-slate-500 font-bold ml-1">BOM Version</Label>
                    <div className="flex gap-1.5">
                      <Select
                        value={selectedBomVersionId || ""}
                        onValueChange={(v) => { setSelectedBomVersionId(v); setSelectedBoqVersionId(null); }}
                      >
                        <SelectTrigger className="bg-slate-50 border-slate-200 h-9">
                          <SelectValue placeholder="Select BOM" />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto">
                          {filteredBomVersions.map((v) => (
                            <SelectItem value={v.id} key={v.id}>
                              V{v.version_number} ({v.status === "approved" ? "Appr" : v.status === "submitted" ? "Lock" : "Draft"})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-amber-500 border border-slate-200 hover:bg-amber-50 bg-white shadow-sm shrink-0"
                        title="Disable Version"
                        disabled={!selectedBomVersionId}
                        onClick={() => {
                          if (selectedBomVersionId && confirm("Are you sure you want to disable this version? It will be moved to 'Disabled Versions'.")) {
                            handleToggleVersionDisabled(selectedBomVersionId, true);
                          }
                        }}
                      >
                        <EyeOff className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-red-500 border border-slate-200 hover:bg-red-50 bg-white shadow-sm shrink-0"
                        disabled={isVersionSubmitted}
                        onClick={() => {
                          if (!selectedBomVersionId) return;
                          openDeleteConfirm("Delete this BOM version?", "BOM Version", async (action) => {
                            try {
                              const resp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedBomVersionId)}?action=${action}`, { method: "DELETE" });
                              if (resp.ok) {
                                toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: "BOM Version removed" });
                                const bomResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=bom`);
                                if (bomResp.ok) {
                                  const bomData = await bomResp.json();
                                  const bomList = bomData.versions || [];
                                  setBomVersions(bomList);
                                  if (bomList.length > 0) setSelectedBomVersionId(bomList[0].id);
                                  else setSelectedBomVersionId(null);
                                }
                              }
                            } catch (e) { console.error(e); toast({ title: "Error", description: "Failed to delete", variant: "destructive" }); }
                          });
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-blue-500 border border-slate-200 hover:bg-blue-50 bg-white shadow-sm shrink-0"
                        title="View Version History"
                        disabled={!selectedBomVersionId}
                        onClick={() => {
                          setHistoryModalVersionId(selectedBomVersionId);
                          setIsHistoryModalOpen(true);
                        }}
                      >
                        <History className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-green-600 border border-slate-200 hover:bg-green-50 bg-white shadow-sm shrink-0"
                        title="Refresh BOM data — use this after a version has been edited and re-approved in Generate BOM"
                        disabled={!selectedBomVersionId && !selectedBoqVersionId}
                        onClick={handleRefreshBomData}
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-indigo-600 border border-slate-200 hover:bg-indigo-50 bg-white shadow-sm shrink-0"
                        title={isBoqVersionFrozen(boqVersions.find(v => v.id === selectedBoqVersionId)) ? "Sync is disabled — this BOQ version is locked, submitted or approved." : "Sync Missing Items — adds items present in the BOM but missing from this BOQ Version, without changing or removing any existing item. No duplicates are added."}
                        disabled={!selectedBoqVersionId || isSyncingFromBom || isBoqVersionFrozen(boqVersions.find(v => v.id === selectedBoqVersionId))}
                        onClick={handleSyncMissingFromBom}
                      >
                        <GitMerge className={cn("h-3.5 w-3.5", isSyncingFromBom && "animate-spin")} />
                      </Button>
                    </div>
                  </div>

                  {/* Container 3: BOQ Version */}
                  <div className="flex-[1] min-w-[200px] space-y-1">
                    <div className="flex justify-between items-center px-1">
                      <div className="flex items-center gap-1.5">
                        <Label className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">BOQ Version</Label>
                        {linkedBomVersion && (
                          <>
                            <span
                              className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-600 border border-blue-100 leading-none whitespace-nowrap"
                              title={`This BOQ version was created from BOM Version V${linkedBomVersion.version_number}`}
                            >
                              BOM: V{linkedBomVersion.version_number}
                            </span>
                            <button
                              onClick={handleOpenBomView}
                              className="text-[9px] text-slate-500 font-bold hover:text-blue-600 hover:underline uppercase leading-none flex items-center gap-0.5"
                              title={`View items from linked BOM Version V${linkedBomVersion.version_number}`}
                            >
                              <Eye className="h-2.5 w-2.5" />
                              BOM View
                            </button>
                          </>
                        )}
                      </div>
                      <button
                        onClick={async () => {
                          if (!confirm("Create a new BOQ version?")) return;
                          try {
                            const resp = await apiFetch("/api/boq-versions", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                project_id: selectedProjectId,
                                type: "boq",
                                copy_from_version: selectedBoqVersionId || selectedBomVersionId
                              })
                            });
                            if (resp.ok) {
                              const newVer = await resp.json();
                              toast({ title: "Success", description: "BOQ Version created" });
                              const prevBoqSourceId = selectedBoqVersionId;
                              const boqResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`);
                              if (boqResp.ok) {
                                const boqData = await boqResp.json();
                                const boqList = boqData.versions || [];
                                setBoqVersions(boqList);
                                setSelectedBomVersionId(null);
                                setSelectedBoqVersionId(newVer.id);

                                // Item structure is copied above, but saved pricing/
                                // calculation settings (percentage, margin, negotiation,
                                // rates, discounts, markups) are not. Offer to copy them
                                // in immediately from an existing BOQ version.
                                if (confirm("Also copy pricing/calculation settings (percentage, margin, negotiation, rates, discounts, markups) from an existing BOQ version into this new version now?")) {
                                  const validSource = prevBoqSourceId && boqList.some((v: any) => v.id === prevBoqSourceId) ? prevBoqSourceId : "";
                                  setCopySettingsSourceVersionId(validSource);
                                  setIsCopySettingsDialogOpen(true);
                                }
                              }
                            }
                          } catch (e) { console.error(e); toast({ title: "Error", description: "Failed to create BOQ version", variant: "destructive" }); }
                        }}
                        className="text-[9px] text-emerald-600 font-bold hover:underline uppercase"
                      >
                        + Create
                      </button>
                    </div>
                    <div className="flex justify-end px-1">
                      <button
                        onClick={() => {
                          if (!selectedBoqVersionId) {
                            toast({ title: "Select a BOQ Version first", variant: "destructive" });
                            return;
                          }
                          setCopySettingsSourceVersionId("");
                          setIsCopySettingsDialogOpen(true);
                        }}
                        disabled={!selectedBoqVersionId}
                        className="text-[9px] text-blue-600 font-bold hover:underline uppercase disabled:text-slate-300 disabled:no-underline flex items-center gap-1"
                        title="Copy pricing/calculation settings from another BOQ version"
                      >
                        <Copy className="h-2.5 w-2.5" />
                        Copy Settings
                      </button>
                    </div>
                    <div className="flex gap-1.5">
                      <Select
                        value={selectedBoqVersionId || ""}
                        onValueChange={(v) => { setSelectedBoqVersionId(v); setSelectedBomVersionId(null); }}
                      >
                        <SelectTrigger className="bg-slate-50 border-slate-200 h-9">
                          <SelectValue placeholder="Select BOQ" />
                        </SelectTrigger>
                        <SelectContent className="max-h-[300px] overflow-y-auto">
                          {filteredBoqVersions.map((v) => {
                            const sourceBom = v.source_version_id
                              ? bomVersions.find(bv => bv.id === v.source_version_id)
                              : null;
                            return (
                              <SelectItem value={v.id} key={v.id}>
                                <div className="flex items-center justify-between w-full gap-2">
                                  <span className="flex items-center gap-1.5">
                                    BOQ C{v.version_number} ({v.status})
                                    {sourceBom && (
                                      <span
                                        className="text-[8px] font-bold px-1 py-0.5 rounded-sm leading-none bg-blue-50 text-blue-600 border border-blue-100 uppercase shrink-0"
                                        title={`Created from BOM Version V${sourceBom.version_number}`}
                                      >
                                        BOM: V{sourceBom.version_number}
                                      </span>
                                    )}
                                  </span>
                                  {v.is_last_final && <span className="bg-green-600 text-white text-[8px] h-3.5 px-1 rounded-sm leading-none uppercase font-bold shrink-0 flex items-center">Final</span>}
                                </div>
                              </SelectItem>
                            );
                          })}
                        </SelectContent>
                      </Select>
                      {(() => {
                        const currentBoqV = filteredBoqVersions.find(v => v.id === selectedBoqVersionId);
                        const showMarkBoqFinal = currentBoqV && currentBoqV.status === "approved" && !currentBoqV.is_last_final;
                        return showMarkBoqFinal ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-9 w-9 text-slate-400 hover:text-green-600 border border-slate-200 hover:bg-green-50 bg-white shadow-sm shrink-0"
                            title="Mark this BOQ Version as Final — only this version will be available in Generate PO"
                            onClick={async () => {
                              if (!selectedBoqVersionId) return;
                              if (!confirm("Mark this BOQ version as Final? Only this version will then be available in Generate PO.")) return;
                              try {
                                const resp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedBoqVersionId)}/make-final`, { method: "POST" });
                                if (resp.ok) {
                                  toast({ title: "Success", description: "BOQ Version marked as Final" });
                                  const boqResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`);
                                  if (boqResp.ok) {
                                    const boqData = await boqResp.json();
                                    setBoqVersions(boqData.versions || []);
                                  }
                                }
                              } catch (e) {
                                console.error("Failed to mark BOQ version final", e);
                                toast({ title: "Error", description: "Failed to mark as final", variant: "destructive" });
                              }
                            }}
                          >
                            <Star className="h-4 w-4" />
                          </Button>
                        ) : null;
                      })()}
                      <SyncToPmsButton
                        type="boq"
                        versionId={selectedBoqVersionId}
                        boqProjectId={selectedProjectId}
                        isFinal={!!filteredBoqVersions.find(v => v.id === selectedBoqVersionId)?.is_last_final}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-red-500 border border-slate-200 hover:bg-red-50 bg-white shadow-sm shrink-0"
                        disabled={isVersionSubmitted}
                        onClick={() => {
                          if (!selectedBoqVersionId) return;
                          openDeleteConfirm("Delete this BOQ version?", "BOQ Version", async (action) => {
                            try {
                              const resp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedBoqVersionId)}?action=${action}`, { method: "DELETE" });
                              if (resp.ok) {
                                toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: "BOQ Version removed" });
                                const boqResp = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId)}?type=boq`);
                                if (boqResp.ok) {
                                  const boqData = await boqResp.json();
                                  const boqList = boqData.versions || [];
                                  setBoqVersions(boqList);
                                  if (boqList.length > 0) setSelectedBoqVersionId(boqList[0].id);
                                  else setSelectedBoqVersionId(null);
                                }
                              }
                            } catch (e) { console.error(e); toast({ title: "Error", description: "Failed to delete", variant: "destructive" }); }
                          });
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 text-slate-400 hover:text-blue-500 border border-slate-200 hover:bg-blue-50 bg-white shadow-sm shrink-0"
                        title="View Version History"
                        disabled={!selectedBoqVersionId}
                        onClick={() => {
                          setHistoryModalVersionId(selectedBoqVersionId);
                          setIsHistoryModalOpen(true);
                        }}
                      >
                        <History className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Row 3: Status & Template Management */}
            <div className="flex flex-wrap items-center gap-x-6 gap-y-4">
              {selectedProjectId && (() => {
                const selProj = projects.find(p => p.id === selectedProjectId);
                return (
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-500 font-bold uppercase">Project Status:</span>
                    <select
                      className="text-xs border border-slate-200 rounded px-2 py-1 bg-white font-semibold focus:ring-1 ring-blue-400 outline-none"
                      value={selProj?.project_status || 'started'}
                      onChange={async (e) => {
                        const newStatus = e.target.value;
                        try {
                          await apiFetch(`/api/boq-projects/${selectedProjectId}`, {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ project_status: newStatus }),
                          });
                          setProjects(prev => prev.map(p => p.id === selectedProjectId ? { ...p, project_status: newStatus } : p));
                        } catch (err) { console.error('Failed to update project status', err); }
                      }}
                    >
                      {PROJECT_STATUSES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                    </select>
                  </div>
                );
              })()}

              <div className="flex gap-2 h-9 ml-auto items-center">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-full px-4 border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-bold shadow-sm"
                  onClick={() => setIsCompareModalOpen(true)}
                >
                  <ArrowRightLeft className="mr-2 h-3.5 w-3.5" />
                  COMPARE VERSIONS
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-full px-4 border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-bold shadow-sm"
                  onClick={() => setIsAnalysisDialogOpen(true)}
                >
                  <BarChart3 className="mr-2 h-3.5 w-3.5" />
                  ANALYSIS
                </Button>

                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      disabled={isVersionSubmitted}
                      title={isVersionSubmitted ? "This version is locked/submitted — templates can't be applied" : undefined}
                      className="bg-white border-slate-200 font-bold h-full px-4 flex items-center gap-2 text-[11px] shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <LayoutTemplate className="h-4 w-4 text-blue-600" />
                      <span className="max-w-[150px] truncate" title={selectedTemplateId ? templates.find(t => t.id === selectedTemplateId)?.name : (activeVersion as any)?.last_template_snapshot?.templateName ? `Applied: ${(activeVersion as any)?.last_template_snapshot?.templateName}` : "Apply Template"}>
                        {selectedTemplateId
                          ? templates.find(t => t.id === selectedTemplateId)?.name
                          : (activeVersion as any)?.last_template_snapshot?.templateName
                            ? `Applied: ${(activeVersion as any)?.last_template_snapshot?.templateName}`
                            : "Apply Template"}
                      </span>
                      <ChevronDown className="h-3 w-3 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[200px] p-0" align="end">
                    <div className="max-h-[250px] overflow-y-auto">
                      {templates.length === 0 ? (
                        <div className="p-3 text-center text-xs text-slate-400">No templates</div>
                      ) : (
                        <div className="p-1">
                          {templates.map((t) => (
                            <div
                              key={t.id}
                              className="flex items-center justify-between p-2 rounded hover:bg-slate-100 cursor-pointer group"
                              onClick={() => handleApplyTemplate(t.id)}
                            >
                              <span className="text-xs font-bold truncate">{t.name}</span>
                              <Trash2
                                className="h-3.5 w-3.5 text-slate-300 hover:text-red-500 opacity-0 group-hover:opacity-100"
                                onClick={(e) => { e.stopPropagation(); handleDeleteTemplate(t.id); }}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>

                <Button
                  variant="outline"
                  size="sm"
                  className="h-full px-4 border-blue-200 text-blue-700 hover:bg-blue-50 text-[11px] font-bold shadow-sm"
                  onClick={() => setIsSaveTemplateDialogOpen(true)}
                >
                  SAVE AS TEMPLATE
                </Button>
              </div>
            </div>

            {/* Compact Summary Bar */}
            {activeVersion && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-1.5 px-4 bg-white border border-slate-200 rounded-lg shadow-sm overflow-hidden text-[11px]">
                <div className="flex items-center gap-2 min-w-fit">
                  <div className="p-1.5 bg-blue-50 rounded text-blue-600"><Briefcase className="h-3.5 w-3.5" /></div>
                  <div className="flex flex-col">
                    <span className="text-[10px] leading-none text-slate-400 font-bold uppercase tracking-tight">Client</span>
                    <span className="text-xs font-semibold text-slate-700">{activeVersion.project_client || "—"}</span>
                  </div>
                </div>

                <div className="hidden md:block w-px h-6 bg-slate-100" />

                <div className="flex items-center gap-2 min-w-fit">
                  <div className="p-1.5 bg-indigo-50 rounded text-indigo-600"><MapPin className="h-3.5 w-3.5" /></div>
                  <div className="flex flex-col">
                    <span className="text-[10px] leading-none text-slate-400 font-bold uppercase tracking-tight">Location</span>
                    <span className="text-xs font-semibold text-slate-700">{activeVersion.project_location || "—"}</span>
                  </div>
                </div>

                <div className="hidden md:block w-px h-6 bg-slate-100" />

                <div className="flex items-center gap-2 min-w-fit">
                  <div className="p-1.5 bg-emerald-50 rounded text-emerald-600"><IndianRupee className="h-3.5 w-3.5" /></div>
                  <div className="flex flex-col">
                    <span className="text-[10px] leading-none text-slate-400 font-bold uppercase tracking-tight">Budget</span>
                    <span className="text-xs font-semibold text-slate-700">₹{(roundOff ? Math.round(generatedBudget) : generatedBudget).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}</span>
                  </div>
                </div>

                <div className="hidden md:block w-px h-6 bg-slate-100" />

                <div className="flex items-center gap-2 min-w-fit">
                  <div className="p-1.5 bg-blue-50 rounded text-blue-600"><IndianRupee className="h-3.5 w-3.5" /></div>
                  <div className="flex flex-col">
                    <span className="text-[10px] leading-none text-slate-400 font-bold uppercase tracking-tight">Project Value</span>
                    <span className="text-xs font-semibold text-slate-700">₹{(roundOff ? Math.round(currentProjectValue) : currentProjectValue).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}</span>
                  </div>
                </div>

                <div className="hidden md:block w-px h-6 bg-slate-100" />

                <div className="hidden md:block w-px h-6 bg-slate-100" />

                <div className="flex items-center gap-2 min-w-fit">
                  <div className={`p-1.5 rounded ${revenue < 0 ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-600'}`}><IndianRupee className="h-3.5 w-3.5" /></div>
                  <div className="flex flex-col">
                    <span className="text-[10px] leading-none text-slate-400 font-bold uppercase tracking-tight">Revenue</span>
                    <span className={`text-xs font-semibold ${revenue < 0 ? 'text-red-600' : 'text-green-600'}`}>₹{(roundOff ? Math.round(revenue) : revenue).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}</span>
                  </div>
                </div>

                <div className="ml-auto flex items-center gap-3">
                  {/* BOQ Import / Export (new, isolated feature) */}
                  {(() => {
                    const boqVer: any = boqVersions.find(v => v.id === selectedBoqVersionId);
                    return (
                      <BomBoqTransferButtons
                        kind="BOQ"
                        projectId={selectedProjectId}
                        projectName={selectedProject?.name}
                        versionId={boqVer ? selectedBoqVersionId : null}
                        versionLabel={boqVer ? `C${boqVer.version_number}` : undefined}
                        importDisabled={isVersionSubmitted}
                        importDisabledReason="This BOQ version is locked or submitted"
                        categoryOrder={categoryOrder}
                        onImported={() => loadBoqItemsAndEdits(selectedBoqVersionId)}
                        onVersionCreated={async (v) => {
                          const r = await apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`);
                          if (r.ok) { const d = await r.json(); setBoqVersions(d.versions || []); }
                          setSelectedBomVersionId(null);
                          setSelectedBoqVersionId(v.id);
                        }}
                        onCategoryOrderApplied={(vid, order) =>
                          setBoqVersions(prev => prev.map(v => v.id === vid ? ({ ...v, category_order: order } as any) : v))
                        }
                      />
                    );
                  })()}
                  {activeVersion?.status === "approved" ? (
                    <Badge variant="outline" className="bg-emerald-100 text-emerald-700 border-emerald-200 text-[10px] font-bold px-2 py-0 h-6">
                      <CheckCircle2 className="h-2.5 w-2.5 mr-1" /> APPROVED
                    </Badge>
                  ) : activeVersion?.status === "edit_requested" ? (
                    <Badge variant="outline" className="bg-indigo-100 text-indigo-700 border-indigo-200 text-[10px] font-bold px-2 py-0 h-6">
                      <Clock className="h-2.5 w-2.5 mr-1" /> EDIT REQUESTED
                    </Badge>
                  ) : isVersionSubmitted ? (
                    <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-200 text-[10px] font-bold px-2 py-0 h-6">
                      <Lock className="h-2.5 w-2.5 mr-1" /> LOCKED
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="bg-blue-50 text-blue-700 border-blue-200 text-[10px] font-bold px-2 py-0 h-6">
                      <Edit3 className="h-2.5 w-2.5 mr-1" /> DRAFT
                    </Badge>
                  )}
                  {snapshot && (
                    <Badge variant="outline" className="bg-blue-600 text-white border-blue-700 text-[10px] font-bold px-2 py-0 h-6 animate-pulse hover:animate-none cursor-help" title={`Highlights show changes since template "${snapshot.templateName || 'Modified'}" was applied`}>
                      <LayoutTemplate className="h-2.5 w-2.5 mr-1" /> TEMPLATE MODIFIED (HIGHLIGHTS ON)
                    </Badge>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Excel Export Dialog */}
        <Dialog open={isExportDialogOpen} onOpenChange={setIsExportDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Select Columns for Excel Export</DialogTitle>
            </DialogHeader>
            {/* Select All (new, additive) — uses the same list/order and saves the same way as the checkboxes below */}
            {(() => {
              const allNames: string[] = ["S.No", "Product / Material", "Description / Location", "HSN", "SAC", "Unit", "Qty", "Rate / Unit", "Total Value (₹)", "Override Rate", "Override Total", ...allCols.map(c => c.name)];
              const allOn = allNames.every(n => selectedExportCols.includes(n));
              return (
                <div className="flex justify-end -mb-2">
                  <button
                    type="button"
                    className="text-xs font-semibold text-blue-600 hover:underline"
                    onClick={() => {
                      const result = allOn ? [] : allNames;
                      setSelectedExportCols(result);
                      try { localStorage.setItem('finalize_excel_export_cols', JSON.stringify(result)); } catch { }
                    }}
                  >
                    {allOn ? "Deselect All" : "Select All"}
                  </button>
                </div>
              );
            })()}
            <div className="grid grid-cols-2 gap-4 py-4">
              {[
                { label: "B: #", name: "S.No" },
                { label: "C: Product / Material", name: "Product / Material" },
                { label: "D: Description / Location", name: "Description / Location" },
                { label: "E: HSN", name: "HSN" },
                { label: "F: SAC", name: "SAC" },
                { label: "G: Unit", name: "Unit" },
                { label: "H: Qty", name: "Qty" },
                { label: "I: Rate / Unit", name: "Rate / Unit" },
                { label: "J: Total Value (₹)", name: "Total Value (₹)" },
                { label: "K: Override Rate (₹)", name: "Override Rate" },
                { label: "L: Override Total (₹)", name: "Override Total" },
                ...allCols.map((c, idx) => ({
                  label: `${getExcelColumnName(idx + 12)}: ${c.name}`,
                  name: c.name
                }))
              ].map(col => (
                <div key={col.name} className="flex items-center space-x-2">
                  <Checkbox
                    id={`col-${col.name}`}
                    checked={selectedExportCols.includes(col.name)}
                    onCheckedChange={(checked) => {
                      if (checked) {
                        setSelectedExportCols(prev => {
                          const next = [...prev, col.name];
                          const order = [
                            "S.No", "Product / Material", "Description / Location",
                            "HSN", "SAC", "Unit", "Qty", "Rate / Unit", "Total Value (₹)",
                            "Override Rate", "Override Total",
                            ...allCols.map(c => c.name)
                          ];
                          const result = order.filter(o => next.includes(o));
                          try { localStorage.setItem('finalize_excel_export_cols', JSON.stringify(result)); } catch { }
                          return result;
                        });
                      } else {
                        setSelectedExportCols(prev => {
                          const result = prev.filter(c => c !== col.name);
                          try { localStorage.setItem('finalize_excel_export_cols', JSON.stringify(result)); } catch { }
                          return result;
                        });
                      }
                    }}
                  />
                  <label
                    htmlFor={`col-${col.name}`}
                    className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                  >
                    {col.label}
                  </label>
                </div>
              ))}
            </div>
            <div className="flex items-center space-x-2 py-2 border-t border-slate-100 mt-2">
              <Checkbox
                id="excel-include-grand-total"
                checked={includeGrandTotal}
                onCheckedChange={(checked) => setIncludeGrandTotal(!!checked)}
              />
              <label
                htmlFor="excel-include-grand-total"
                className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
              >
                Include Grand Total
              </label>
            </div>
            {discountState.active && (
              <div className="flex items-center space-x-2 py-2">
                <Checkbox
                  id="excel-include-discount"
                  checked={includeDiscountInExport}
                  onCheckedChange={(checked) => setIncludeDiscountInExport(!!checked)}
                />
                <label
                  htmlFor="excel-include-discount"
                  className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                >
                  Include Discount &amp; Final Total (after discount)
                </label>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsExportDialogOpen(false)}>Cancel</Button>
              <Button className="bg-green-600 hover:bg-green-700" onClick={performExcelExport}>Download Excel</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* PDF Export Dialog */}
        <Dialog open={isPdfExportDialogOpen} onOpenChange={setIsPdfExportDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Select Columns for PDF Export</DialogTitle>
            </DialogHeader>
            {/* Select All (new, additive) — uses the same list/order and saves the same way as the checkboxes below */}
            {(() => {
              const allNames: string[] = ["S.No", "Product / Material", "Description", "HSN", "SAC", "Unit", "Qty", "Rate", "Total", "Override Rate", "Override Total", ...allCols.map(c => c.name)];
              const allOn = allNames.every(n => selectedPdfExportCols.includes(n));
              return (
                <div className="flex justify-end -mb-2">
                  <button
                    type="button"
                    className="text-xs font-semibold text-blue-600 hover:underline"
                    onClick={() => {
                      const result = allOn ? [] : allNames;
                      setSelectedPdfExportCols(result);
                      try { localStorage.setItem('finalize_pdf_export_cols', JSON.stringify(result)); } catch { }
                    }}
                  >
                    {allOn ? "Deselect All" : "Select All"}
                  </button>
                </div>
              );
            })()}
            <div className="grid grid-cols-2 gap-4 py-4">
              {[
                { label: "#", name: "S.No" },
                { label: "Product / Material", name: "Product / Material" },
                { label: "Description", name: "Description" },
                { label: "HSN", name: "HSN" },
                { label: "SAC", name: "SAC" },
                { label: "Unit", name: "Unit" },
                { label: "Qty", name: "Qty" },
                { label: "Rate (₹)", name: "Rate" },
                { label: "Total (₹)", name: "Total" },
                { label: "Override Rate (₹)", name: "Override Rate" },
                { label: "Override Total (₹)", name: "Override Total" },
                ...allCols.map(c => ({
                  label: c.name,
                  name: c.name
                }))
              ].map(col => (
                <div key={col.name} className="flex items-center space-x-2">
                  <Checkbox
                    id={`pdf-col-${col.name}`}
                    checked={selectedPdfExportCols.includes(col.name)}
                    onCheckedChange={(checked) => {
                      if (checked) {
                        setSelectedPdfExportCols(prev => {
                          const next = [...prev, col.name];
                          const order = [
                            "S.No", "Product / Material", "Description", "HSN", "SAC",
                            "Unit", "Qty", "Rate", "Total",
                            "Override Rate", "Override Total",
                            ...allCols.map(c => c.name)
                          ];
                          const result = order.filter(o => next.includes(o));
                          try { localStorage.setItem('finalize_pdf_export_cols', JSON.stringify(result)); } catch { }
                          return result;
                        });
                      } else {
                        setSelectedPdfExportCols(prev => {
                          const result = prev.filter(c => c !== col.name);
                          try { localStorage.setItem('finalize_pdf_export_cols', JSON.stringify(result)); } catch { }
                          return result;
                        });
                      }
                    }}
                  />
                  <label
                    htmlFor={`pdf-col-${col.name}`}
                    className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                  >
                    {col.label}
                  </label>
                </div>
              ))}
            </div>
            <div className="flex items-center space-x-2 py-2 border-t border-slate-100 mt-2">
              <Checkbox
                id="pdf-include-grand-total"
                checked={includeGrandTotal}
                onCheckedChange={(checked) => setIncludeGrandTotal(!!checked)}
              />
              <label
                htmlFor="pdf-include-grand-total"
                className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
              >
                Include Grand Total
              </label>
            </div>
            {discountState.active && (
              <div className="flex items-center space-x-2 py-2">
                <Checkbox
                  id="pdf-include-discount"
                  checked={includeDiscountInExport}
                  onCheckedChange={(checked) => setIncludeDiscountInExport(!!checked)}
                />
                <label
                  htmlFor="pdf-include-discount"
                  className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                >
                  Include Discount &amp; Final Total (after discount)
                </label>
              </div>
            )}
            <div className="flex items-center space-x-2 py-2">
              <Checkbox
                id="pdf-include-company-address"
                checked={includePdfCompanyAddress}
                onCheckedChange={(checked) => {
                  const next = !!checked;
                  setIncludePdfCompanyAddress(next);
                  try { localStorage.setItem('finalize_pdf_include_address', String(next)); } catch { }
                }}
              />
              <label
                htmlFor="pdf-include-company-address"
                className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
              >
                Include Company Address / GSTN / PAN
              </label>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsPdfExportDialogOpen(false)}>Cancel</Button>
              <Button className="bg-red-600 hover:bg-red-700" onClick={() => { setIsPdfExportDialogOpen(false); handleDownloadPdf(); }}>Download PDF</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {/* Column Manager Dialog */}
        <Dialog open={isColumnManagerOpen} onOpenChange={setIsColumnManagerOpen}>
          <DialogContent className="max-w-[450px]">
            <DialogHeader>
              <DialogTitle className="text-lg font-bold">Manage Column Visibility</DialogTitle>
              <DialogDescription className="text-xs">Select columns you want to display in the main table.</DialogDescription>
            </DialogHeader>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 py-4 max-h-[400px] overflow-y-auto px-1">
              <div className="space-y-3">
                <h4 className="text-[10px] font-black uppercase tracking-widest text-slate-400 border-b pb-1">Predefined Columns</h4>
                {[
                  { label: "S.No", id: "sno" },
                  { label: "Product / Material", id: "product" },
                  { label: "Description / Location", id: "description" },
                  { label: "HSN", id: "hsn" },
                  { label: "SAC", id: "sac" },
                  { label: "Unit", id: "unit" },
                  { label: "Qty", id: "qty" },
                  { label: "Rate", id: "rate" },
                  { label: "System Total (J)", id: "system_total" },
                  { label: "Override Rate (K)", id: "override_rate" },
                  { label: "Override Total (L)", id: "override_total" }
                ].map((col) => {
                  const mapping: Record<string, string> = {
                    sno: "S.No", product: "Product / Material", description: "Description / Location",
                    hsn: "HSN", sac: "SAC", rate: "Rate", unit: "Unit", qty: "Qty",
                    system_total: "System Total (J)", override_rate: "Rate (K)", override_total: "Total (L)"
                  };
                  const colName = mapping[col.id];
                  const isVisible = !hiddenCols.includes(colName);
                  return (
                    <div key={col.id} className="flex items-center space-x-2.5">
                      <Checkbox
                        id={`mgr-col-${col.id}`}
                        checked={isVisible}
                        onCheckedChange={(checked) => handleHideColumn(colName, !checked)}
                      />
                      <label htmlFor={`mgr-col-${col.id}`} className="text-[12px] font-semibold text-slate-700 cursor-pointer">
                        {col.label}
                      </label>
                    </div>
                  );
                })}
              </div>

              {allCols.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-[10px] font-black uppercase tracking-widest text-slate-400 border-b pb-1">Custom Columns</h4>
                  {allCols.map((col) => (
                    <div key={col.name} className="flex items-center space-x-2.5">
                      <Checkbox
                        id={`mgr-custom-${col.name}`}
                        checked={!col.hideColumn}
                        onCheckedChange={(checked) => handleHideColumn(col.name, !checked)}
                      />
                      <label htmlFor={`mgr-custom-${col.name}`} className="text-[12px] font-semibold text-slate-700 cursor-pointer truncate max-w-[150px]">
                        {col.name}
                      </label>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <DialogFooter className="bg-slate-50 border-t p-4 -m-6 mt-4">
              <Button onClick={() => setIsColumnManagerOpen(false)} className="bg-slate-800 text-white font-bold h-9 px-6 uppercase text-[11px]">Close</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* NEW: Price Updates dialog — "Pending Changes" tab lists every material
            whose master-catalog rate no longer matches what was captured on this
            BOQ; "History" tab is the mandatory audit trail of every Update/Ignore
            decision made here, who made it, and what was synced. */}
        <Dialog
          open={isPriceChangesDialogOpen}
          onOpenChange={(open) => {
            setIsPriceChangesDialogOpen(open);
            if (open && priceDialogTab === "history") loadPriceUpdateAudit();
          }}
        >
          <DialogContent className="max-w-[700px]">
            <DialogHeader>
              <DialogTitle className="text-lg font-bold flex items-center gap-2">
                <TrendingUp className="w-5 h-5 text-red-500" />
                Material Price Updates
              </DialogTitle>
              <DialogDescription className="text-xs">
                {priceDialogTab === "pending"
                  ? "These materials' rates have changed in the catalog since they were added to this BOQ. Update the item(s) below if the new rate should be reflected here."
                  : "Every Update or Ignore decision made on this BOQ's price changes, with who made it and what was synced."}
              </DialogDescription>
            </DialogHeader>

            <div className="flex items-center gap-1 border-b border-slate-200 -mx-1 px-1">
              <button
                type="button"
                onClick={() => setPriceDialogTab("pending")}
                className={`px-3 py-2 text-[11px] font-bold uppercase tracking-wide border-b-2 -mb-px ${priceDialogTab === "pending" ? "border-amber-600 text-amber-700" : "border-transparent text-slate-400 hover:text-slate-600"}`}
              >
                Pending Changes{priceChanges.length > 0 ? ` (${priceChanges.length})` : ""}
              </button>
              <button
                type="button"
                onClick={() => { setPriceDialogTab("history"); loadPriceUpdateAudit(); }}
                className={`px-3 py-2 text-[11px] font-bold uppercase tracking-wide border-b-2 -mb-px flex items-center gap-1.5 ${priceDialogTab === "history" ? "border-amber-600 text-amber-700" : "border-transparent text-slate-400 hover:text-slate-600"}`}
              >
                <History className="w-3.5 h-3.5" />
                History
              </button>
            </div>

            {priceDialogTab === "pending" ? (
              <>
                <div className="max-h-[400px] overflow-y-auto -mx-1 px-1 space-y-2 py-2">
                  {priceChanges.length === 0 ? (
                    <div className="text-center text-slate-500 py-8 text-sm">No price changes detected.</div>
                  ) : (
                    priceChanges.map((c, idx) => (
                      <div key={`${c.itemId}-${c.materialId}-${idx}`} className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="text-[12px] font-bold text-slate-800 truncate">{c.materialName}</div>
                          <div className="text-[10px] text-slate-500 truncate">in {c.itemName}</div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <div className="flex items-center gap-2 text-[12px] font-bold">
                            <span className="text-slate-400 line-through">₹{c.oldRate.toLocaleString()}</span>
                            <span className="text-slate-300">→</span>
                            <span className={c.newRate > c.oldRate ? "text-red-600" : "text-green-600"}>₹{c.newRate.toLocaleString()}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-[10px] px-2 text-slate-500 hover:bg-slate-100 font-bold"
                              disabled={isResolvingPriceChange}
                              onClick={() => resolvePriceChanges([{ itemId: c.itemId, materialId: c.materialId }], "ignore")}
                            >
                              Ignore
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-[10px] px-2 border-amber-300 text-amber-700 hover:bg-amber-100 font-bold bg-white"
                              disabled={isResolvingPriceChange}
                              onClick={() => resolvePriceChanges([{ itemId: c.itemId, materialId: c.materialId }], "update")}
                            >
                              Update
                            </Button>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
                <DialogFooter className="bg-slate-50 border-t p-4 -m-6 mt-4 flex items-center justify-between sm:justify-between">
                  <Button
                    variant="outline"
                    className="h-9 px-4 font-bold uppercase text-[11px] border-slate-300"
                    disabled={priceChanges.length === 0 || isResolvingPriceChange}
                    onClick={() => resolvePriceChanges(priceChanges.map(c => ({ itemId: c.itemId, materialId: c.materialId })), "ignore")}
                  >
                    Ignore All
                  </Button>
                  <div className="flex items-center gap-2">
                    <Button
                      className="bg-amber-600 hover:bg-amber-700 text-white font-bold h-9 px-6 uppercase text-[11px]"
                      disabled={priceChanges.length === 0 || isResolvingPriceChange}
                      onClick={() => resolvePriceChanges(priceChanges.map(c => ({ itemId: c.itemId, materialId: c.materialId })), "update")}
                    >
                      {isResolvingPriceChange ? "Updating..." : "Update All"}
                    </Button>
                    <Button onClick={() => setIsPriceChangesDialogOpen(false)} className="bg-slate-800 text-white font-bold h-9 px-6 uppercase text-[11px]">Close</Button>
                  </div>
                </DialogFooter>
              </>
            ) : (
              <>
                <div className="max-h-[450px] overflow-y-auto -mx-1 px-1 py-2">
                  {isLoadingPriceAudit ? (
                    <div className="text-center text-slate-500 py-8 text-sm">Loading history...</div>
                  ) : priceUpdateAudit.length === 0 ? (
                    <div className="text-center text-slate-500 py-8 text-sm">No price update decisions have been recorded yet.</div>
                  ) : (
                    <table className="w-full text-[11px]">
                      <thead className="sticky top-0 bg-white">
                        <tr className="text-left text-slate-500 uppercase text-[9px] border-b border-slate-200">
                          <th className="py-2 pr-2">Material</th>
                          <th className="py-2 pr-2">Shop</th>
                          <th className="py-2 pr-2">Rate</th>
                          <th className="py-2 pr-2">Action</th>
                          <th className="py-2 pr-2">Product</th>
                          <th className="py-2 pr-2">BOQ</th>
                          <th className="py-2 pr-2">BOM</th>
                          <th className="py-2 pr-2">By</th>
                          <th className="py-2 pr-2">When</th>
                        </tr>
                      </thead>
                      <tbody>
                        {priceUpdateAudit.map((row: any, idx: number) => (
                          <tr key={row.id || idx} className="border-b border-slate-100">
                            <td className="py-2 pr-2 font-bold text-slate-800">{row.material_name}</td>
                            <td className="py-2 pr-2 text-slate-500">{row.shop_name || "—"}</td>
                            <td className="py-2 pr-2">
                              <span className="text-slate-400 line-through">₹{Number(row.previous_rate).toLocaleString()}</span>
                              {" → "}
                              <span className="font-bold">₹{Number(row.new_rate).toLocaleString()}</span>
                            </td>
                            <td className="py-2 pr-2">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${row.action === "Updated" ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-600"}`}>
                                {row.action}
                              </span>
                            </td>
                            <td className="py-2 pr-2 text-slate-500">{row.manage_product_status}</td>
                            <td className="py-2 pr-2 text-slate-500">{row.boq_status}</td>
                            <td className="py-2 pr-2 text-slate-500">{row.bom_status}</td>
                            <td className="py-2 pr-2 text-slate-500">{row.user_name || "—"}</td>
                            <td className="py-2 pr-2 text-slate-500 whitespace-nowrap">{row.created_at ? new Date(row.created_at).toLocaleString() : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
                <DialogFooter className="bg-slate-50 border-t p-4 -m-6 mt-4">
                  <Button onClick={() => setIsPriceChangesDialogOpen(false)} className="bg-slate-800 text-white font-bold h-9 px-6 uppercase text-[11px]">Close</Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
        {/* BOM Items Section — one card+table per product */}
        {selectedProjectId && (
          <div className="space-y-4">
            {/* Header — bulk actions (Delete Selected / Labour Only) now live next to the
                "Table Actions" button below, right where the selection checkboxes are, instead
                of up here. Kept as a named function so both the standalone button below and the
                existing "Table Actions" dropdown entry keep using the exact same logic. */}
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-bold text-gray-800">BOQ Items</h2>
            </div>

            {!selectedBoqVersionId && selectedBomVersionId && (
              <div className="bg-blue-50 border border-blue-200 rounded-xl p-6 text-center">
                <p className="text-sm font-semibold text-blue-800">This is the incoming Final BOM Version.</p>
                <p className="text-xs text-blue-600 mt-1">Click "+ Create" next to BOQ Version above to bring its materials in and start working on the BOQ.</p>
              </div>
            )}

            {/* Search and Category Filters */}
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col gap-4">
              <div className="flex flex-col md:flex-row justify-between items-center gap-4">
                <div className="relative w-full max-w-md">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <Input
                    value={boqSearchTerm}
                    onChange={(e) => setBoqSearchTerm(e.target.value)}
                    placeholder="Search product name, category or description..."
                    className="pl-10 h-11 border-slate-200 shadow-sm focus:ring-blue-500 rounded-lg text-sm"
                  />
                  {boqSearchTerm && (
                    <button
                      onClick={() => setBoqSearchTerm("")}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {/* NEW: "New Items" button — blinks while the BOQ has newly added
                    (synced from BOM) items. Click = show only those items;
                    click again = back to the full list. Uses the existing
                    showNewItemsOnly / newItemsCount state. */}
                {(newItemsCount > 0 || showNewItemsOnly) && (
                  <>
                    {!showNewItemsOnly && (
                      <style>{`
                        @keyframes newItemsBlink {
                          0%, 49% { opacity: 1; }
                          50%, 100% { opacity: 0.3; }
                        }
                        .new-items-blink { animation: newItemsBlink 0.8s steps(1, end) infinite; }
                      `}</style>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowNewItemsOnly(v => !v)}
                      title={showNewItemsOnly ? "Click to clear the filter and show all items" : `${newItemsCount} new item(s) added — click to show only these`}
                      className={`flex items-center gap-2 h-11 px-4 rounded-lg border text-[11px] font-bold uppercase tracking-wide shrink-0 cursor-pointer ${showNewItemsOnly
                        ? "bg-indigo-600 border-indigo-700 text-white shadow-md"
                        : "new-items-blink bg-indigo-500 border-indigo-600 text-white shadow-md"
                        }`}
                    >
                      <Plus className="w-4 h-4" />
                      {showNewItemsOnly ? `Showing New (${newItemsCount}) · Clear` : `New Items (${newItemsCount})`}
                    </button>
                  </>
                )}

                {/* NEW: Price Update alert — blinks non-stop whenever any material
                    used in this BOQ has a rate in the master catalog that no longer
                    matches the rate captured when it was added here. Silent/grey
                    and disabled when everything is up to date. */}
                {priceChanges.length > 0 && (
                  <style>{`
                    @keyframes priceUpdateBlink {
                      0%, 49% { opacity: 1; }
                      50%, 100% { opacity: 0.3; }
                    }
                    .price-update-blink { animation: priceUpdateBlink 0.8s steps(1, end) infinite; }
                  `}</style>
                )}
                <button
                  type="button"
                  onClick={() => { setPriceDialogTab("pending"); setIsPriceChangesDialogOpen(true); }}
                  title={priceChanges.length > 0 ? `${priceChanges.length} material price change(s) detected — click to view` : "Click to view price update history"}
                  className={`flex items-center gap-2 h-11 px-4 rounded-lg border text-[11px] font-bold uppercase tracking-wide shrink-0 ${priceChanges.length > 0
                    ? "price-update-blink bg-red-500 border-red-600 text-white shadow-md cursor-pointer"
                    : "bg-slate-50 border-slate-200 text-slate-400 cursor-default"
                    }`}
                >
                  <TrendingUp className="w-4 h-4" />
                  {isCheckingPriceChanges && priceChanges.length === 0
                    ? "Checking Prices..."
                    : priceChanges.length > 0
                      ? `Price Updated (${priceChanges.length})`
                      : "Prices Up To Date"}
                </button>

                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-bold uppercase text-slate-400 tracking-wider">Per Page:</span>
                    <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v))}>
                      <SelectTrigger className="w-[85px] h-9 bg-slate-50 border-slate-200 text-xs font-bold">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="10">10 Items</SelectItem>
                        <SelectItem value="25">25 Items</SelectItem>
                        <SelectItem value="50">50 Items</SelectItem>
                        <SelectItem value="100">100 Items</SelectItem>
                        <SelectItem value="5000">Show All</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="text-[11px] font-bold text-slate-500 bg-slate-100 px-3 py-1.5 rounded-full border border-slate-200">
                    Showing <span className="text-blue-600">{filteredBoqItems.length}</span> of <span className="text-slate-400">{boqItems.length}</span> Items
                  </div>
                </div>
              </div>

              {categoryOrder.length > 0 && (
                <div className="border-t pt-3 overflow-x-auto">
                  <Reorder.Group as="div" axis="x" values={categoryOrder} onReorder={(newOrder) => {
                    setCategoryOrder(newOrder);
                  }} className="flex justify-start h-auto flex-nowrap gap-1 bg-slate-100/50 p-1 rounded">
                    <button
                      onClick={() => setCategoryFilter("all")}
                      className={`text-[10px] font-bold px-4 py-2 uppercase tracking-wider rounded-md transition-all shrink-0 ${categoryFilter === "all" ? "bg-white text-blue-600 shadow-sm" : "text-slate-600 hover:bg-slate-50"}`}
                    >
                      All ({boqItems.length})
                    </button>
                    {categoryOrder.map((cat) => (
                      <CategoryReorderItem
                        key={cat}
                        cat={cat}
                        isVersionSubmitted={isVersionSubmitted}
                        activeVersionId={activeVersionId}
                        selectedProjectId={selectedProjectId}
                        latestCategoryOrderRef={latestCategoryOrderRef}
                        toast={toast}
                        categoryFilter={categoryFilter}
                        setCategoryFilter={setCategoryFilter}
                        boqItems={boqItems}
                        categoryOrder={categoryOrder}
                        setCategoryOrder={setCategoryOrder}
                      />
                    ))}
                  </Reorder.Group>
                </div>
              )}
            </div>

            {boqItems.length === 0 ? (

              <Card>
                <CardContent className="text-gray-500 text-center py-10">
                  No products found for this version. Go to Create BOQ to add products.
                </CardContent>
              </Card>
            ) : (
              <Card className={`border-2 border-gray-200 shadow-sm ${isTableActionsOpen ? 'overflow-visible' : 'overflow-hidden'} ${isFullscreen ? 'fixed inset-0 z-50 m-0 p-6 bg-white overflow-auto' : ''}`}>
                {isFullscreen && (
                  <div className="absolute top-4 right-6 z-50">
                    <Button variant="ghost" onClick={() => setIsFullscreen(false)} className="bg-white/80">Close</Button>
                  </div>
                )}
                {!isVersionSubmitted && (
                  <div className="flex items-center gap-3 p-4 bg-gray-50/80 border-b relative" ref={tableActionsRef}>
                    <div className="relative inline-block">
                      <button
                        type="button"
                        onClick={() => setIsTableActionsOpen(o => !o)}
                        aria-haspopup="listbox"
                        aria-expanded={isTableActionsOpen}
                        className={cn(
                          "flex items-center gap-2 pl-3 pr-2.5 py-2 rounded-[14px] border text-[11px] font-bold uppercase tracking-wide transition-all duration-200",
                          "bg-white/80 backdrop-blur-md border-slate-200 text-slate-600 shadow-sm hover:shadow-md hover:border-blue-200 hover:text-blue-600",
                          isTableActionsOpen && "border-blue-300 ring-2 ring-blue-100 text-blue-600 shadow-md"
                        )}
                      >
                        <Settings2 className="h-3.5 w-3.5 shrink-0" />
                        <span>Table Actions</span>
                        <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", isTableActionsOpen && "rotate-180")} />
                      </button>

                      <div
                        role="listbox"
                        aria-label="Table actions"
                        className={cn(
                          "absolute z-50 mt-2 w-80 origin-top-left rounded-[14px] border border-white/60",
                          "bg-white/90 backdrop-blur-xl shadow-2xl shadow-slate-300/50 ring-1 ring-black/5",
                          "transition-all duration-200 ease-out",
                          isTableActionsOpen
                            ? "opacity-100 scale-100 translate-y-0 pointer-events-auto"
                            : "opacity-0 scale-95 -translate-y-1 pointer-events-none"
                        )}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setIsTableActionsOpen(false);
                            return;
                          }
                          if (e.key === "ArrowDown") {
                            e.preventDefault();
                            setActiveTableActionIndex(i => Math.min(i + 1, filteredTableActions.length - 1));
                          } else if (e.key === "ArrowUp") {
                            e.preventDefault();
                            setActiveTableActionIndex(i => Math.max(i - 1, 0));
                          } else if (e.key === "Enter") {
                            e.preventDefault();
                            const action = filteredTableActions[activeTableActionIndex];
                            if (action && !action.disabled) {
                              action.onClick();
                              setIsTableActionsOpen(false);
                            }
                          }
                        }}
                      >
                        <div className="p-2 border-b border-slate-100">
                          <div className="relative">
                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 pointer-events-none" />
                            <input
                              type="text"
                              value={tableActionsSearch}
                              onChange={(e) => { setTableActionsSearch(e.target.value); setActiveTableActionIndex(0); }}
                              placeholder="Search table action..."
                              aria-label="Search table action"
                              autoFocus={isTableActionsOpen}
                              className="w-full pl-8 pr-7 py-1.5 text-[11px] rounded-lg border border-slate-200 bg-slate-50/70 focus:bg-white focus:border-blue-300 focus:ring-2 focus:ring-blue-100 outline-none transition-all"
                            />
                            {tableActionsSearch && (
                              <button
                                type="button"
                                onClick={() => setTableActionsSearch("")}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-300 hover:text-slate-500 transition-colors"
                                aria-label="Clear search"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
                          {/* Round Off — kept as its own toggle row since it's a persistent setting, not a one-off action */}
                          {"round off".includes(tableActionsSearch.toLowerCase()) && (
                            <div className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-slate-600 hover:bg-slate-50 transition-colors">
                              <Label htmlFor="round-off-toggle" className="flex items-center gap-2 cursor-pointer">
                                <Percent className="w-3.5 h-3.5" />
                                Round Off
                              </Label>
                              <Checkbox
                                id="round-off-toggle"
                                checked={roundOff}
                                onCheckedChange={(checked) => setRoundOff(!!checked)}
                              />
                            </div>
                          )}

                          {filteredTableActions.map((action, idx) => (
                            <button
                              key={action.id}
                              type="button"
                              role="option"
                              aria-selected={idx === activeTableActionIndex}
                              disabled={action.disabled}
                              onMouseEnter={() => setActiveTableActionIndex(idx)}
                              onClick={() => {
                                if (action.disabled) return;
                                action.onClick();
                                setIsTableActionsOpen(false);
                              }}
                              className={cn(
                                "w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors",
                                action.disabled
                                  ? "text-slate-300 cursor-not-allowed"
                                  : idx === activeTableActionIndex
                                    ? action.destructive ? "bg-red-50 text-red-600" : "bg-blue-50 text-blue-600"
                                    : action.destructive ? "text-red-500 hover:bg-red-50" : "text-slate-600 hover:bg-slate-50"
                              )}
                            >
                              {action.icon}
                              {action.label}
                            </button>
                          ))}

                          {filteredTableActions.length === 0 && !"round off".includes(tableActionsSearch.toLowerCase()) && (
                            <div className="px-2.5 py-4 text-center text-[10px] text-slate-400">No matching action</div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Active "New Items" filter chip — sits right next to Table Actions with a
                        clear (×) button so the filter can be removed without opening the menu. */}
                    {showNewItemsOnly && (
                      <div className="inline-flex items-center gap-1.5 h-9 pl-3 pr-1.5 rounded-[14px] border border-indigo-200 bg-indigo-50 text-[11px] font-bold uppercase tracking-wide text-indigo-700 shadow-sm">
                        <Filter className="w-3.5 h-3.5" />
                        New Items ({filteredBoqItems.length})
                        <button
                          type="button"
                          onClick={() => setShowNewItemsOnly(false)}
                          title="Clear New Items filter"
                          aria-label="Clear New Items filter"
                          className="ml-0.5 inline-flex items-center justify-center h-6 w-6 rounded-full text-indigo-500 hover:bg-indigo-100 hover:text-indigo-800 transition-colors"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}

                    {/* Bulk actions for the current checkbox selection — shown right next to
                        "Table Actions" (moved here from above the search bar per request).
                        Same handlers as before; nothing about what they do has changed. */}
                    {selectedProductIds.size > 0 && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-9 gap-1.5 rounded-[14px] border-slate-200 bg-white/80 text-[11px] font-bold uppercase tracking-wide text-slate-600 shadow-sm hover:border-blue-200 hover:text-blue-600"
                          onClick={handleLabourOnlyBulk}
                        >
                          <Briefcase className="h-3.5 w-3.5" />
                          Labour Only ({selectedProductIds.size})
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-9 gap-1.5 rounded-[14px] border-slate-200 bg-white/80 text-[11px] font-bold uppercase tracking-wide text-slate-600 shadow-sm hover:border-blue-200 hover:text-blue-600"
                          onClick={handleSupplyOnlyBulk}
                        >
                          <Package className="h-3.5 w-3.5" />
                          Supply Only ({selectedProductIds.size})
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="h-9 gap-1.5 rounded-[14px] text-[11px] font-bold uppercase tracking-wide"
                          disabled={isVersionSubmitted}
                          onClick={() => {
                            openDeleteConfirm(`Delete ${selectedProductIds.size} selected product(s)?`, `${selectedProductIds.size} products`, async (action) => {
                              try {
                                await Promise.all(
                                  Array.from(selectedProductIds).map(id => apiFetch(`/api/boq-items/${id}?action=${action}`, { method: "DELETE" }))
                                );
                                setBoqItems(prev => prev.filter(i => !selectedProductIds.has(i.id)));
                                setSelectedProductIds(new Set());
                                toast({ title: action === 'trash' ? "Moved to Trash" : "Archived", description: `${selectedProductIds.size} product(s) removed` });
                              } catch {
                                toast({ title: "Error", description: "Failed to delete selected products", variant: "destructive" });
                              }
                            });
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete Selected ({selectedProductIds.size})
                        </Button>
                      </>
                    )}
                  </div>
                )}


                {!isVersionSubmitted && (hiddenCols.length > 0 || boqItems.some(i => {
                  let td = i.table_data; if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
                  return !!td.finalize_hide_row;
                })) && (
                    <div className="flex flex-col gap-2 p-3 bg-orange-50/50 border-b border-orange-100 overflow-x-auto whitespace-nowrap scrollbar-hide">
                      {hiddenCols.length > 0 && (
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] font-semibold uppercase tracking-widest text-orange-600 mr-2 flex-shrink-0">Hidden Columns:</span>
                          {hiddenCols.map(colName => (
                            <button
                              key={colName}
                              onClick={() => handleHideColumn(colName, false)}
                              className="flex items-center gap-1.5 px-2.5 py-1 bg-white border border-orange-200 rounded-full text-[11px] font-bold text-orange-700 hover:bg-orange-100 hover:border-orange-300 transition-all shadow-sm group"
                            >
                              <Eye size={12} className="text-orange-400 group-hover:text-orange-600" />
                              {colName}
                              <span className="text-[9px] opacity-70 ml-1">Restore</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {boqItems.some(i => {
                        let td = i.table_data; if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
                        return !!td.finalize_hide_row;
                      }) && (
                          <div className="flex items-center gap-2">
                            <span className="text-[10px] font-semibold uppercase tracking-widest text-orange-600 mr-2 flex-shrink-0">Hidden Rows:</span>
                            {boqItems.filter(i => {
                              let td = i.table_data; if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
                              return !!td.finalize_hide_row;
                            }).map(item => {
                              let td = item.table_data; if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
                              const productName = td.product_name || td.name || "Unknown Product";
                              return (
                                <button
                                  key={item.id}
                                  onClick={async () => {
                                    let td = item.table_data; if (typeof td === 'string') try { td = JSON.parse(td); } catch { td = {}; }
                                    await apiFetch(`/api/boq-items/${item.id}`, {
                                      method: "PUT",
                                      headers: { "Content-Type": "application/json" },
                                      body: JSON.stringify({ table_data: { ...td, finalize_hide_row: false } }),
                                    });
                                    loadBoqItemsAndEdits(activeVersionId);
                                  }}
                                  className="flex items-center gap-1.5 px-2.5 py-1 bg-white border border-orange-200 rounded-full text-[11px] font-bold text-orange-700 hover:bg-orange-100 hover:border-orange-300 transition-all shadow-sm group"
                                >
                                  <Eye size={12} className="text-orange-400 group-hover:text-orange-600" />
                                  <span className="max-w-[150px] truncate">{productName}</span>
                                  <span className="text-[9px] opacity-70 ml-1">Restore</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                    </div>
                  )}

                {/* Pagination Navigation */}
                {totalPages > 1 && (
                  <div className="py-3 px-6 border-b bg-slate-50/50 flex flex-col md:flex-row items-center justify-between gap-4">
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => setCurrentPage(1)}
                        disabled={currentPage === 1}
                      >
                        <ChevronLeft className="h-4 w-4" />
                        <ChevronLeft className="h-4 w-4 -ml-2" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                        disabled={currentPage === 1}
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </Button>

                      <div className="flex items-center gap-1 mx-2">
                        {Array.from({ length: Math.min(5, totalPages) }).map((_, i) => {
                          let pageNum = 1;
                          if (totalPages <= 5) pageNum = i + 1;
                          else if (currentPage <= 3) pageNum = i + 1;
                          else if (currentPage >= totalPages - 2) pageNum = totalPages - 4 + i;
                          else pageNum = currentPage - 2 + i;

                          if (pageNum <= 0 || pageNum > totalPages) return null;

                          return (
                            <Button
                              key={pageNum}
                              variant={currentPage === pageNum ? "default" : "outline"}
                              size="sm"
                              className={cn(
                                "h-8 min-w-[32px] px-2 text-[11px] font-bold",
                                currentPage === pageNum ? "bg-blue-600 hover:bg-blue-700" : ""
                              )}
                              onClick={() => setCurrentPage(pageNum)}
                            >
                              {pageNum}
                            </Button>
                          );
                        })}
                      </div>

                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                        disabled={currentPage === totalPages}
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => setCurrentPage(totalPages)}
                        disabled={currentPage === totalPages}
                      >
                        <ChevronRight className="h-4 w-4" />
                        <ChevronRight className="h-4 w-4 -ml-2" />
                      </Button>
                    </div>

                    <div className="text-[11px] font-bold text-slate-500 uppercase tracking-tight">
                      Page <span className="text-blue-600 font-black">{currentPage}</span> of {totalPages}
                    </div>
                  </div>
                )}

                <div className="overflow-x-auto">
                  <table className="border-collapse text-sm min-w-full">
                    <thead>
                      {/* Excel-style Column Labels */}
                      <tr className="bg-gray-100 border-b border-gray-200 text-[11px] font-semibold text-gray-700">
                        {!hiddenPredefinedCols.sno && (
                          <th
                            style={{ left: 0 }}
                            className="sticky left-0 border-r border-gray-200 py-1.5 text-center bg-gray-100 z-30 col-grip col-grip-sticky"
                          >
                            A
                          </th>
                        )}
                        {!hiddenPredefinedCols.sno && (
                          <th
                            style={{ left: gripWidth }}
                            className="sticky border-r border-gray-200 py-1.5 text-center text-gray-700 bg-gray-100 z-30 col-sno col-sno-sticky"
                          >
                            B
                          </th>
                        )}
                        {!hiddenPredefinedCols.product && (
                          <th
                            style={{ left: hiddenPredefinedCols.sno ? 0 : gripWidth + snoWidth }}
                            className="sticky border-r border-gray-200 py-1.5 text-center bg-gray-100 z-30 col-product col-product-sticky"
                          >
                            C
                          </th>
                        )}
                        {!hiddenPredefinedCols.description && <th className="border-r border-gray-200 py-1.5 text-center col-description">D</th>}
                        {!hiddenPredefinedCols.hsn && <th className="border-r border-gray-200 py-1.5 text-center col-hsn">E</th>}
                        {!hiddenPredefinedCols.sac && <th className="border-r border-gray-200 py-1.5 text-center col-sac">F</th>}
                        {!hiddenPredefinedCols.unit && <th className="border-r border-gray-200 py-1.5 text-center col-unit">G</th>}
                        {!hiddenPredefinedCols.qty && <th className="border-r border-gray-200 py-1.5 text-center col-qty">H</th>}
                        {!hiddenPredefinedCols.rate && <th className="border-r border-gray-200 py-1.5 text-center col-rate">I</th>}
                        {!hiddenPredefinedCols.system_total && <th className="border-r border-gray-200 py-1.5 text-center text-gray-700 col-system_total">J</th>}
                        {!hiddenPredefinedCols.override_rate && <th className="border-r border-gray-200 py-1.5 text-center text-gray-700 col-override_rate">K</th>}
                        {!hiddenPredefinedCols.override_total && <th className="border-r border-gray-200 py-1.5 text-center text-gray-700 col-override_total">L</th>}
                        {allCols.filter(c => !c.hideColumn).map((col, idx) => (
                          <th key={idx} className={`border-r border-gray-200 py-1.5 text-center text-slate-900 text-[11px] font-semibold bg-gray-50 col-${col.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`}>
                            {getExcelColumnName(idx + 12)}
                          </th>
                        ))}
                      </tr>
                      {/* Grouping Header Row */}
                      <tr className="bg-gray-100 text-slate-900 text-[13px] font-semibold uppercase tracking-widest border-b border-gray-200">
                        <th colSpan={10 - (hiddenPredefinedCols.sno ? 2 : 0) - (hiddenPredefinedCols.product ? 1 : 0) - (hiddenPredefinedCols.description ? 1 : 0) - (hiddenPredefinedCols.hsn ? 1 : 0) - (hiddenPredefinedCols.sac ? 1 : 0) - (hiddenPredefinedCols.rate ? 1 : 0) - (hiddenPredefinedCols.unit ? 1 : 0) - (hiddenPredefinedCols.qty ? 1 : 0) - (hiddenPredefinedCols.system_total ? 1 : 0)} className="py-2.5 border-r border-gray-200 bg-gray-50/40">Item Details</th>
                        {(!hiddenPredefinedCols.override_rate || !hiddenPredefinedCols.override_total) && (
                          <th colSpan={2 - (hiddenPredefinedCols.override_rate ? 1 : 0) - (hiddenPredefinedCols.override_total ? 1 : 0)} className="py-2.5 border-r border-gray-200 bg-gray-50 text-gray-700">OVERRIDE</th>
                        )}
                        <th colSpan={allCols.filter(c => !c.hideColumn).length} className="py-2.5 bg-gray-50 text-gray-700">Custom Filters & Totals</th>
                      </tr>
                      <Reorder.Group
                        as="tr"
                        axis="x"
                        values={allCols.filter(c => !c.hideColumn)}
                        onReorder={handleColumnReorder}
                        className="bg-gray-200 text-slate-900 border-b border-gray-300 text-[12px] font-semibold uppercase tracking-wider shadow-sm"
                      >
                        {!hiddenPredefinedCols.sno && (
                          <th
                            style={{ left: 0 }}
                            className="sticky left-0 border-r border-gray-300 px-2 py-2.5 text-center bg-gray-200 z-30 col-grip col-grip-sticky group relative"
                          >
                            <GripVertical size={18} className="mx-auto text-gray-500" />
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('grip', e)}
                              onDoubleClick={() => autoFitColumn('grip')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.sno && (
                          <th
                            style={{ left: gripWidth }}
                            className="sticky border-r border-gray-300 px-1 py-2.5 text-left text-[11px] group relative bg-gray-200 z-30 col-sno col-sno-sticky"
                          >
                            <div className="flex flex-col items-center gap-1.5 justify-center">
                              <div className="flex items-center justify-between w-full gap-1">
                                <span className="font-bold text-[10px] text-gray-700">S.No</span>
                                {!isVersionSubmitted && (
                                  <button onClick={() => handleHideColumn("S.No", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                                )}
                              </div>
                              {!isVersionSubmitted && (
                                <input
                                  type="checkbox"
                                  checked={paginatedBoqItems.length > 0 && paginatedBoqItems.every(i => selectedProductIds.has(i.id))}
                                  ref={el => {
                                    if (el) {
                                      const some = paginatedBoqItems.some(i => selectedProductIds.has(i.id));
                                      const all = paginatedBoqItems.every(i => selectedProductIds.has(i.id));
                                      el.indeterminate = some && !all;
                                    }
                                  }}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    const nextSelected = new Set(selectedProductIds);
                                    if (checked) {
                                      paginatedBoqItems.forEach(item => nextSelected.add(item.id));
                                    } else {
                                      paginatedBoqItems.forEach(item => nextSelected.delete(item.id));
                                    }
                                    setSelectedProductIds(nextSelected);
                                  }}
                                  className="w-3.5 h-3.5 cursor-pointer accent-blue-600 rounded"
                                />
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('sno', e)}
                              onDoubleClick={() => autoFitColumn('sno')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.product && (
                          <th
                            style={{ left: hiddenPredefinedCols.sno ? 0 : gripWidth + snoWidth }}
                            className="sticky border-r border-gray-300 px-3 py-2.5 text-left text-[11px] group relative bg-gray-200 z-30 col-product col-product-sticky"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span>Product / Material</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Product / Material", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('product', e)}
                              onDoubleClick={() => autoFitColumn('product')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.description && (
                          <th className="border-r border-gray-300 px-3 py-2.5 text-left text-[11px] group relative col-description">
                            <div className="flex items-center justify-between gap-1">
                              <span>Description / Location</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Description / Location", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('description', e)}
                              onDoubleClick={() => autoFitColumn('description')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.hsn && (
                          <th className="border-r border-gray-300 px-1 py-2.5 text-center text-[11px] group relative col-hsn">
                            <div className="flex items-center justify-between gap-1 px-1">
                              <span className="w-full text-center">HSN</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("HSN", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('hsn', e)}
                              onDoubleClick={() => autoFitColumn('hsn')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.sac && (
                          <th className="border-r border-gray-300 px-1 py-2.5 text-center text-[11px] group relative col-sac">
                            <div className="flex items-center justify-between gap-1 px-1">
                              <span className="w-full text-center">SAC</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("SAC", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('sac', e)}
                              onDoubleClick={() => autoFitColumn('sac')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.unit && (
                          <th className="border-r border-gray-300 px-1 py-2.5 text-center text-[11px] group relative col-unit">
                            <div className="flex items-center justify-between gap-1 px-1">
                              <span className="w-full text-center">Unit</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Unit", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('unit', e)}
                              onDoubleClick={() => autoFitColumn('unit')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.qty && (
                          <th className="border-r border-gray-300 px-1 py-2.5 text-center text-[11px] group relative col-qty">
                            <div className="flex items-center justify-between gap-1 px-1">
                              <span className="w-full text-center">Qty</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Qty", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('qty', e)}
                              onDoubleClick={() => autoFitColumn('qty')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.rate && (
                          <th className="border-r border-gray-300 px-1 py-2.5 text-right text-[11px] group relative col-rate">
                            <div className="flex items-center justify-between gap-1">
                              <span className="w-full text-right">Rate</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Rate", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('rate', e)}
                              onDoubleClick={() => autoFitColumn('rate')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.system_total && (
                          <th className="border-r border-gray-300 px-1 py-1.5 text-right text-gray-800 bg-gray-50/20 text-[11px] group relative col-system_total">
                            <div className="flex items-center justify-between gap-1">
                              <span className="w-full text-right">System Total (J)</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("System Total (J)", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('system_total', e)}
                              onDoubleClick={() => autoFitColumn('system_total')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.override_rate && (
                          <th className="border-r border-gray-300 px-1 py-1.5 text-center text-gray-800 bg-gray-50/20 text-[11px] group relative col-override_rate">
                            <div className="flex flex-col items-center justify-center gap-1">
                              <div className="flex items-center gap-1 justify-center">
                                <select
                                  value={globalOverrideType}
                                  disabled={isVersionSubmitted}
                                  onChange={async (e) => {
                                    const newType = e.target.value as "value" | "percentage";
                                    setGlobalOverrideType(newType);
                                    setOverrideTypes(prev => {
                                      const next = { ...prev };
                                      boqItems.forEach(item => {
                                        next[item.id] = newType;
                                      });
                                      return next;
                                    });
                                    try {
                                      const updates = boqItems.map(item =>
                                        saveItemLayout(item.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, newType)
                                      );
                                      await Promise.all(updates);
                                      toast({ title: "Success", description: `Override rate column type updated to ${newType === "percentage" ? "percentage" : "rupee"}.` });
                                    } catch (err) {
                                      console.error("Failed to save override type globally:", err);
                                    }
                                  }}
                                  className="w-10 border border-gray-300 rounded px-0.5 py-0.5 text-[9px] font-bold bg-white text-gray-700 outline-none"
                                >
                                  <option value="value">₹</option>
                                  <option value="percentage">%</option>
                                </select>
                                {!isVersionSubmitted && (
                                  <button
                                    onClick={handleOpenHistoryDialog}
                                    className="text-gray-400 hover:text-blue-500 bg-white p-0.5 border border-gray-200 rounded hover:bg-blue-50 transition-all shadow-sm"
                                    title="Load override rates from another version"
                                  >
                                    <History size={10} />
                                  </button>
                                )}
                              </div>
                              <input
                                type="number"
                                value={globalOverrideValue}
                                disabled={isVersionSubmitted}
                                onWheel={(e) => e.currentTarget.blur()}
                                onChange={(e) => {
                                  const newVal = e.target.value;
                                  setGlobalOverrideValue(newVal);
                                  setOverrideRates(prev => {
                                    const updated = { ...prev };
                                    boqItems.forEach(item => {
                                      updated[item.id] = newVal;
                                    });
                                    return updated;
                                  });
                                }}
                                onBlur={async (e) => {
                                  const newVal = e.target.value;
                                  setGlobalOverrideValue(newVal);
                                  setOverrideRates(prev => {
                                    const updated = { ...prev };
                                    boqItems.forEach(item => {
                                      updated[item.id] = newVal;
                                    });
                                    return updated;
                                  });
                                  // Persist to database for all items
                                  await Promise.all(
                                    boqItems.map(item =>
                                      saveItemLayout(item.id, undefined, undefined, undefined, undefined, newVal === "" ? undefined : newVal, undefined, undefined, globalOverrideType)
                                    )
                                  );
                                }}
                                placeholder="0.00"
                                className="w-16 border border-gray-300 rounded px-1 py-0.5 text-[9px] font-semibold bg-white text-gray-700 outline-none text-center"
                              />
                              <span className="text-[10px] text-gray-600">Rate</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Rate (K)", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('override_rate', e)}
                              onDoubleClick={() => autoFitColumn('override_rate')}
                            />
                          </th>
                        )}
                        {!hiddenPredefinedCols.override_total && (
                          <th className="border-r border-gray-300 px-1 py-1.5 text-right text-gray-800 bg-gray-50/20 text-[11px] group relative col-override_total">
                            <div className="flex items-center justify-between gap-1">
                              <span className="w-full text-right">Total (L)</span>
                              {!isVersionSubmitted && (
                                <button onClick={() => handleHideColumn("Total (L)", true)} className="text-gray-400 hover:text-orange-500 opacity-0 group-hover:opacity-100 transition-opacity" title="Hide Column"><EyeOff size={10} /></button>
                              )}
                            </div>
                            <div
                              className="absolute right-0 top-0 bottom-0 w-[4px] hover:w-[8px] bg-slate-300/30 hover:bg-blue-500 cursor-col-resize z-40 transition-all select-none"
                              onMouseDown={(e) => startResize('override_total', e)}
                              onDoubleClick={() => autoFitColumn('override_total')}
                            />
                          </th>
                        )}
                        {allCols.map((col, realIdx) => {
                          if (col.hideColumn) return null;
                          return (
                            <DraggableHeaderCol
                              key={col.name}
                              col={col}
                              idx={realIdx}
                              isVersionSubmitted={isVersionSubmitted}
                              allCols={allCols}
                              getExcelColumnName={getExcelColumnName}
                              handleGlobalCalculation={handleGlobalCalculation}
                              globalColSettings={globalColSettings}
                              handleHideColumn={handleHideColumn}
                              boqItems={boqItems}
                              customColumns={customColumns}
                              customColumnValues={customColumnValues}
                              saveItemLayout={saveItemLayout}
                              toast={toast}

                              setCustomColumns={setCustomColumns}
                              setCustomColumnValues={setCustomColumnValues}
                              setGlobalColSettings={setGlobalColSettings}
                              openDeleteConfirm={openDeleteConfirm}
                              handleClearColumnFormula={handleClearColumnFormula}
                              handleApplyColumnFormula={handleApplyColumnFormula}
                              startResize={startResize}
                              autoFitColumn={autoFitColumn}
                              versionId={activeVersionId}
                            />
                          );
                        })}
                      </Reorder.Group>
                    </thead>
                    <Reorder.Group
                      axis="y"
                      values={paginatedBoqItems}
                      onReorder={async (newPaginatedItems) => {
                        if (boqSearchTerm || categoryFilter !== "all") return;

                        const startIndex = (currentPage - 1) * pageSize;
                        const newBoqItems = [...boqItems];
                        newBoqItems.splice(startIndex, newPaginatedItems.length, ...newPaginatedItems);
                        setBoqItems(newBoqItems);

                        if (isVersionSubmitted) return;

                        try {
                          const resp = await apiFetch("/api/boq-items/reorder", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ itemIds: newBoqItems.map((i) => i.id) }),
                          });

                          if (resp.ok) {
                            toast({
                              title: "Sequence Saved",
                              description: "BOM item order has been updated.",
                            });
                          } else {
                            throw new Error("Failed to save order");
                          }
                        } catch (e) {
                          console.error("Sort order sync failed:", e);
                          toast({
                            title: "Error",
                            description: "Failed to save row order",
                            variant: "destructive",
                          });
                        }
                      }}
                      as="tbody"
                    >
                      {paginatedBoqItems.map((boqItem, boqIdx) => {


                        let tableData = boqItem.table_data || {};
                        if (typeof tableData === "string") {
                          try { tableData = JSON.parse(tableData); } catch { tableData = {}; }
                        }

                        if (tableData.finalize_hide_row) return null;

                        const currentStep11Items: Step11Item[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
                        const derivedProductName = tableData.product_name || boqItem.estimator || "—";
                        const productName = (derivedProductName === "Manual Product" || derivedProductName === "Manual" || boqItem.estimator === "manual_product" || boqItem.estimator === "Manual")
                          ? (currentStep11Items[0]?.title || currentStep11Items[0]?.description || derivedProductName)
                          : derivedProductName;
                        let category = tableData.category || (boqItem as any).category || "";
                        if (!category) {
                          if (Array.isArray(tableData.materialLines)) {
                            for (const line of tableData.materialLines) {
                              if (line.category) { category = line.category; break; }
                            }
                          }
                          if (!category && Array.isArray(tableData.step11_items)) {
                            for (const s11 of tableData.step11_items) {
                              if (s11.category) { category = s11.category; break; }
                            }
                          }
                          if (!category && tableData.product_info?.category) category = tableData.product_info.category;
                        }

                        const isSelected = selectedProductIds.has(boqItem.id);
                        // Rows that were pulled in automatically (or via the
                        // manual "Sync from BOM" button) after an edit
                        // request added new items to the BOM — these get a
                        // distinct highlight so it's obvious which rows are
                        // new vs. already reviewed/priced.
                        // NOTE: this must NOT use copied_from_item_id — every
                        // item copied during the initial "Create BOQ Version"
                        // bulk copy also has that set, so it would flag the
                        // whole table as "new". synced_from_bom_at is only
                        // ever stamped by the post-creation sync-from-bom
                        // endpoint, so it correctly identifies just the
                        // delta items added after the version already existed.
                        const isNewlySynced = !!tableData.synced_from_bom_at;

                        // When Convert to LS: use grand total as rate, qty becomes 1. Also,
                        // items converted to Lump Sum always use the step11 breakup total,
                        // never a leftover targetRequiredQty/materialLines from before the
                        // conversion.
                        const isLumpSum = tableData.is_lump_sum === true || productUnits[boqItem.id]?.toLowerCase() === 'ls';
                        let total = 0;
                        let rateSqft = 0;
                        if (tableData.targetRequiredQty !== undefined && tableData.targetRequiredQty !== null) {
                          if (tableData.materialLines) {
                            const result = computeBoqLsAware(tableData.configBasis, tableData.materialLines, tableData.targetRequiredQty);
                            const manualTotal = currentStep11Items.filter((it: any) => it.manual).reduce((s: number, it: any) =>
                              s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)), 0);
                            total = result.grandTotal + manualTotal;
                          } else {
                            total = currentStep11Items.reduce((s: number, it: any) =>
                              s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
                          }
                          rateSqft = tableData.targetRequiredQty > 0 ? total / tableData.targetRequiredQty : total;
                        } else {
                          total = currentStep11Items.reduce((s: number, it: any) =>
                            s + (it.qty || 0) * ((it.supply_rate || 0) + (it.install_rate || 0)), 0);
                          rateSqft = (currentStep11Items[0]?.qty ?? 0) > 0 ? total / (currentStep11Items[0]?.qty || 1) : total;
                        }
                        if (isLumpSum) {
                          total = tableData.ls_frozen_total !== undefined ? Number(tableData.ls_frozen_total) : total;
                          rateSqft = total;
                        }

                        // ── Fixed-rate / standard-rate override (mirrors getItemMetrics) ──
                        if (tableData.use_standard_rate && tableData.materialLines) {
                          try {
                            const baseQty = Number(tableData.configBasis?.baseRequiredQty || 1);
                            const resBase = computeBoq(
                              { ...tableData.configBasis, wastagePctDefault: 0 },
                              tableData.materialLines.map((l: any) => ({ ...l, applyWastage: false })),
                              baseQty
                            );
                            // CHANGED: use the BOM's saved total_cost for Fixed Rate items so BOQ matches BOM
                            const savedTotalCost = Number(tableData.total_cost ?? tableData.configBasis?.total_cost ?? 0);
                            rateSqft = savedTotalCost > 0 ? savedTotalCost / baseQty : resBase.grandTotal / baseQty;
                            total = rateSqft * (isLumpSum ? 1 : (tableData.targetRequiredQty || 1));
                          } catch { }
                        } else if (tableData.use_fixed_rate) {
                          rateSqft = Number(tableData.fixed_rate || 0);
                          total = rateSqft * (isLumpSum ? 1 : (tableData.targetRequiredQty || 1));
                        }

                        const manualDesc = productDescriptions[boqItem.id] ?? (
                          tableData.subcategory || currentStep11Items[0]?.description || category || ""
                        );

                        const entry = clusterItems(filteredBoqItems).find(e => e.items.some(i => i.id === boqItem.id));
                        const group = entry?.group;
                        const groupOpen = !!group && openCombined.includes(group.id);
                        let summary: React.ReactNode = null;
                        if (group && entry!.items[0].id === boqItem.id) {
                          const parts = entry!.items.map(item => {
                            const td: any = typeof item.table_data === "string" ? JSON.parse(item.table_data) : item.table_data || {};
                            const { itemRate, itemQty } = getItemMetrics(td);
                            const qty = getEffectiveQty(td, item.id, productQuantities, productUnits, itemQty);
                            const system = roundOff ? Math.round(itemRate * qty) : itemRate * qty;
                            const type = overrideTypes[item.id] ?? globalOverrideType ?? "value";
                            const raw = parseFloat((overrideRates[item.id] ?? globalOverrideValue) || "0") || 0;
                            const rate = type === "percentage" ? itemRate * raw / 100 : raw;
                            const markup = roundOff ? Math.round(Math.round(rate) * qty) : rate * qty;
                            const final = raw !== 0 ? (type === "percentage" ? system + markup : markup) : system;
                            const unit = productUnits[item.id] ?? String(td.configBasis?.requiredUnitType || td.unit || td.step11_items?.[0]?.unit || "nos");
                            return { td, qty, unit, system, final };
                          });
                          const details = groupDetails(entry!.items);
                          const qty = parts[0].qty;
                          const unit = group.unit || parts[0].unit;
                          const system = parts.reduce((a, p) => a + p.system, 0);
                          const final = parts.reduce((a, p) => a + p.final, 0);
                          const money = (v: number) => "₹" + v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
                          const cell = (hidden: boolean | undefined, content: React.ReactNode) => !hidden && <td className="border-r px-2 py-2 text-xs text-center">{content}</td>;
                          const hide = hiddenPredefinedCols as any;
                          summary = (
                            <tr className="bg-purple-50 border-b border-purple-200 font-semibold">
                              {cell(hide.sno, clusterItems(filteredBoqItems).findIndex(e => e.group?.id === group.id) + 1)}
                              {cell(hide.sno, null)}
                              {cell(hide.product, <>
                                <div>{group.name}</div>
                                <button type="button" className="text-[10px] text-purple-700 underline"
                                  onClick={() => setOpenCombined(p => groupOpen ? p.filter(x => x !== group.id) : [...p, group.id])}>
                                  {groupOpen ? "Hide products" : "Show products"}
                                </button>
                              </>)}
                              {cell(hide.description, <div title={details.description} className="max-h-10 overflow-y-auto text-left font-normal leading-5">{details.description}</div>)}
                              {cell(hide.hsn, details.hsn || "—")}
                              {cell(hide.sac, details.sac || "—")}
                              {cell(hide.unit, unit)}
                              {cell(hide.qty, qty)}
                              {cell(hide.rate, qty ? money(system / qty) : "")}
                              {cell(hide.system_total, money(system))}
                              {cell(hide.override_rate, "—")}
                              {cell(hide.override_total, money(final))}
                              {allCols.map(col => (
                                <td key={col.name} className="border-r px-2 py-2 text-xs text-center">
                                  {money(entry!.items.reduce((a, i) => a + (calculatedColumnTotals.itemRowValues[i.id]?.[col.name] || 0), 0))}
                                </td>
                              ))}
                            </tr>
                          );
                        }

                        return (
                          <React.Fragment key={boqItem.id}>
                            {summary}
                            {(!group || groupOpen) && (
                              <Reorder.Item
                                key={boqItem.id}
                                value={boqItem}
                                as="tr"
                                className={`hover:bg-blue-50/40 cursor-default transition-colors border-b border-gray-100 group ${isSelected ? "bg-blue-50/60" : "bg-white"}`}
                              >
                                {!hiddenPredefinedCols.sno && (
                                  <td
                                    style={{ left: 0, cursor: "grab" }}
                                    className={`sticky left-0 border-r px-2 py-1.5 text-center align-middle z-20 transition-colors ${isSelected ? "bg-blue-50" : "bg-gray-50"} col-grip col-grip-sticky`}
                                  >
                                    <div className="flex flex-col items-center gap-1">
                                      <span className="text-[10px] font-bold text-gray-500">
                                        {filteredBoqItems.findIndex(i => i.id === boqItem.id) + 1}
                                      </span>
                                      {isNewlySynced && (
                                        <span
                                          title="Newly added from BOM (not yet reviewed)"
                                          className="text-[8px] font-bold text-[#3730A3] bg-[#E9E7FD] rounded px-1 py-0.5 leading-none"
                                        >
                                          NEW
                                        </span>
                                      )}
                                      <div className="text-gray-300 hover:text-blue-400 transition-colors flex items-center justify-center">

                                        <GripVertical size={14} className="mx-auto" />
                                      </div>
                                    </div>
                                  </td>
                                )}
                                {!hiddenPredefinedCols.sno && (
                                  <td
                                    style={{ left: gripWidth }}
                                    className={`sticky border-r px-2 py-1.5 text-center align-middle z-20 transition-colors ${isSelected ? "bg-blue-50" : "bg-white group-hover:bg-blue-50"} col-sno col-sno-sticky`}
                                  >
                                    <div className="flex flex-col items-center gap-2">
                                      <input
                                        type="checkbox"
                                        checked={isSelected}
                                        disabled={isVersionSubmitted}
                                        onChange={e => {
                                          setSelectedProductIds(prev => {
                                            const next = new Set(prev);
                                            e.target.checked ? next.add(boqItem.id) : next.delete(boqItem.id);
                                            return next;
                                          });
                                        }}
                                        className="w-4 h-4 rounded accent-blue-600 cursor-pointer"
                                      />
                                    </div>
                                  </td>
                                )}
                                {!hiddenPredefinedCols.product && (
                                  <td
                                    style={{ left: hiddenPredefinedCols.sno ? 0 : gripWidth + snoWidth }}
                                    className={`sticky border-r px-1.5 py-1 font-medium text-gray-800 text-[10px] align-middle z-20 transition-colors ${isSelected ? "bg-blue-50" : (isNewlySynced ? "bg-[#E9E7FD]" : "bg-white group-hover:bg-blue-50")} col-product col-product-sticky`}
                                  >
                                    <div className="flex items-center gap-2">
                                      {(() => {
                                        const imgSrc = parseProductImage(tableData.image);
                                        return imgSrc ? (
                                          <div className="flex-shrink-0">
                                            <img
                                              src={imgSrc}
                                              alt={productName}
                                              className="h-10 w-10 object-cover rounded border shadow-sm"
                                              title="Product Image"
                                              onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                            />
                                          </div>
                                        ) : null;
                                      })()}
                                      <div className="flex flex-col gap-0.5">
                                        <div className="font-bold leading-tight line-clamp-2">{productName}</div>
                                        {category && <div className="text-[8px] text-blue-500 font-extrabold uppercase tracking-tighter">{category}</div>}
                                      </div>
                                    </div>
                                  </td>
                                )}
                                {!hiddenPredefinedCols.description && (
                                  <td className="border-r px-1.5 py-1 align-middle col-description">
                                    <textarea
                                      value={manualDesc || tableData.finalize_description || ""}
                                      disabled={isVersionSubmitted}
                                      onChange={e => setProductDescriptions(prev => ({ ...prev, [boqItem.id]: e.target.value }))}
                                      onBlur={() => {
                                        const newDesc = productDescriptions[boqItem.id] ?? "";
                                        const oldDesc = tableData.finalize_description ?? "";
                                        saveItemLayout(boqItem.id, undefined, undefined, productDescriptions[boqItem.id], undefined, undefined, undefined, undefined, undefined,
                                          oldDesc !== newDesc ? { field: "Description", oldValue: oldDesc, newValue: newDesc } : undefined);
                                      }}
                                      rows={2}
                                      className={`w-full border-none rounded p-1 text-[10px] focus:ring-1 ring-blue-300 outline-none bg-transparent resize-y min-h-[35px] leading-tight ${getIsModified(boqItem.id, "description", manualDesc) ? "text-[#1E3A8A] font-bold italic bg-[#EFF6FF] ring-2 ring-[#BFDBFE] rounded" : ""}`}
                                      placeholder="Description..."
                                    />
                                  </td>
                                )}
                                {!hiddenPredefinedCols.hsn && (
                                  <td className="border-r px-2 py-1 text-center font-semibold text-gray-700 text-[10px] align-middle bg-gray-50/30 col-hsn">
                                    {tableData.hsn_code || (tableData.hsn_sac_type === 'hsn' ? tableData.hsn_sac_code : "") || ((!tableData.hsn_sac_type || String(tableData.hsn_sac_type).toLowerCase() === 'hsn') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—"}
                                  </td>
                                )}
                                {!hiddenPredefinedCols.sac && (
                                  <td className="border-r px-2 py-1 text-center font-semibold text-gray-700 text-[10px] align-middle bg-gray-50/30 col-sac">
                                    {tableData.sac_code || (tableData.hsn_sac_type === 'sac' ? tableData.hsn_sac_code : "") || ((String(tableData.hsn_sac_type).toLowerCase() === 'sac') ? (tableData.tax_code_value || tableData.hsn_sac_code) : "") || "—"}
                                  </td>
                                )}
                                {!hiddenPredefinedCols.unit && (
                                  <td className="border-r px-2 py-1 text-center font-medium text-gray-800 align-middle col-unit">
                                    <input
                                      type="text"
                                      value={(() => {
                                        if (tableData.is_lump_sum) return "LS";
                                        const defaultUnit = (tableData.materialLines && tableData.targetRequiredQty !== undefined)
                                          ? (tableData.configBasis?.requiredUnitType || tableData.unit || "Sqft")
                                          : (currentStep11Items[0]?.unit || tableData.unit || "nos");
                                        return productUnits[boqItem.id] ?? defaultUnit;
                                      })()}
                                      disabled={isVersionSubmitted || tableData.is_lump_sum}
                                      onChange={e => {
                                        const newUnit = e.target.value;
                                        setProductUnits(prev => ({ ...prev, [boqItem.id]: newUnit }));
                                        if (newUnit.toLowerCase() === 'ls') {
                                          setProductQuantities(prev => ({ ...prev, [boqItem.id]: "1" }));
                                        }
                                      }}
                                      onBlur={() => {
                                        const currentUnit = productUnits[boqItem.id];
                                        const oldUnit = tableData.finalize_unit ?? "";
                                        const unitChange = oldUnit !== (currentUnit ?? "") ? { field: "Unit", oldValue: oldUnit, newValue: currentUnit } : undefined;
                                        if (currentUnit?.toLowerCase() === 'ls') {
                                          saveItemLayout(boqItem.id, undefined, undefined, undefined, "1", undefined, currentUnit, undefined, undefined, unitChange);
                                        } else {
                                          saveItemLayout(boqItem.id, undefined, undefined, undefined, undefined, undefined, currentUnit, undefined, undefined, unitChange);
                                        }
                                      }}
                                      className={`w-full border-none rounded p-0.5 text-[10px] focus:ring-1 ring-blue-300 outline-none ${tableData.is_lump_sum ? 'bg-transparent text-gray-500' : 'bg-transparent'} text-center font-semibold h-7 ${(() => {
                                        const defaultUnit = (tableData.targetRequiredQty !== undefined && tableData.targetRequiredQty !== null)
                                          ? (tableData.configBasis?.requiredUnitType || tableData.unit || "Sqft")
                                          : (currentStep11Items[0]?.unit || tableData.unit || "nos");
                                        return getIsModified(boqItem.id, "unit", productUnits[boqItem.id] ?? defaultUnit);
                                      })() ? "text-[#1E3A8A] font-bold underline bg-[#EFF6FF] ring-2 ring-[#BFDBFE] rounded" : ""}`}
                                      placeholder="Unit"
                                    />
                                  </td>
                                )}
                                {!hiddenPredefinedCols.qty && (
                                  <td className="border-r px-2 py-1 text-center font-semibold text-gray-800 align-middle w-32 min-w-[100px]">
                                    {(() => {
                                      // Qty always starts out synced from the BOM's Project Target
                                      // (targetRequiredQty) whenever the page loads — see the
                                      // restoredQtys / getEffectiveQty seeding logic. It stays a
                                      // normal editable field on top of that, so it can still be
                                      // typed over directly here when needed.
                                      const effQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));
                                      return (
                                        <input
                                          type="number"
                                          value={effQty}
                                          disabled={isVersionSubmitted || tableData.is_lump_sum || (productUnits[boqItem.id]?.toLowerCase() === 'ls')}
                                          onWheel={(e) => e.currentTarget.blur()}
                                          onChange={e => {
                                            const newQty = e.target.value;
                                            const isLS = productUnits[boqItem.id]?.toLowerCase() === 'ls';
                                            if (isLS) return;
                                            setProductQuantities(prev => ({ ...prev, [boqItem.id]: newQty }));
                                          }}
                                          onBlur={async () => {
                                            const newQty = productQuantities[boqItem.id];
                                            const oldQty = tableData.finalize_qty;
                                            await saveItemLayout(boqItem.id, undefined, undefined, undefined, productQuantities[boqItem.id], undefined, undefined, undefined, undefined,
                                              String(oldQty ?? "") !== String(newQty ?? "") ? { field: "Quantity", oldValue: oldQty, newValue: newQty } : undefined);
                                          }}
                                          className={`w-full border border-transparent focus:border-2 focus:border-blue-500 rounded p-0.5 text-[10px] focus:text-[12px] focus:ring-1 ring-blue-300 outline-none transition-all duration-150 ease-out focus:relative focus:z-30 focus:shadow-md ${(tableData.is_lump_sum || (productUnits[boqItem.id]?.toLowerCase() === 'ls')) ? 'bg-transparent text-gray-500' : 'bg-blue-100/50'} focus:bg-white text-center font-semibold h-7 focus:h-8 ${getIsModified(boqItem.id, "qty", effQty) ? "text-[#1E3A8A] font-extrabold border-2 border-[#93C5FD] ring-2 ring-[#BFDBFE] rounded" : ""}`}
                                          placeholder="Qty"
                                        />
                                      );
                                    })()}
                                  </td>
                                )}
                                {!hiddenPredefinedCols.rate && (
                                  <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-500 text-[10px] align-middle">
                                    ₹{(roundOff ? Math.round(rateSqft) : rateSqft).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                                  </td>
                                )}
                                {!hiddenPredefinedCols.system_total && (
                                  <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-800 bg-gray-50 align-middle text-[10px] w-32">
                                    ₹{(() => {
                                      const displayQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));
                                      const rawVal = rateSqft * displayQty;
                                      return (roundOff ? Math.round(rawVal) : rawVal).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 });
                                    })()}
                                  </td>
                                )}
                                {!hiddenPredefinedCols.override_rate && (
                                  <td className="border-r px-1 py-1 text-center font-semibold text-gray-800 align-middle w-20">
                                    <div className="flex flex-col gap-0.5">
                                      <input
                                        type="number"
                                        value={overrideRates[boqItem.id] ?? globalOverrideValue}
                                        disabled={isVersionSubmitted}
                                        onWheel={(e) => e.currentTarget.blur()}
                                        onChange={e => {
                                          setOverrideRates(prev => ({ ...prev, [boqItem.id]: e.target.value }));
                                          setOverrideTypes(prev => ({ ...prev, [boqItem.id]: globalOverrideType }));
                                        }}
                                        onBlur={async (e) => {
                                          const val = e.target.value;
                                          setOverrideRates(prev => ({ ...prev, [boqItem.id]: val }));
                                          setOverrideTypes(prev => ({ ...prev, [boqItem.id]: globalOverrideType }));
                                          const oldRate = tableData.finalize_override_rate ?? "";
                                          const newRate = val === "" ? "" : val;
                                          await saveItemLayout(boqItem.id, undefined, undefined, undefined, undefined, val === "" ? undefined : val, undefined, undefined, globalOverrideType,
                                            String(oldRate) !== String(newRate) ? { field: "Override Rate", oldValue: oldRate, newValue: newRate } : undefined);
                                        }}
                                        className={`w-full border border-transparent focus:border-2 focus:border-blue-500 rounded p-0.5 text-[10px] focus:text-[12px] focus:ring-1 ring-gray-300 outline-none bg-gray-50 focus:bg-white text-center font-semibold h-6 focus:h-7 transition-all duration-150 ease-out focus:relative focus:z-30 focus:shadow-md ${getIsModified(boqItem.id, "rate", overrideRates[boqItem.id] ?? "") ? "text-[#1E3A8A] font-extrabold border-2 border-[#93C5FD] ring-2 ring-[#BFDBFE] rounded" : ""}`}
                                        placeholder="0.00"
                                      />
                                      {globalOverrideType === "percentage" && (
                                        <div className="text-[8px] text-blue-600 font-semibold text-center bg-blue-50 rounded px-1 py-0.5">
                                          {(() => {
                                            const pctVal = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
                                            const computedRate = rateSqft * pctVal / 100;
                                            return `≈ ₹${roundOff ? Math.round(computedRate) : computedRate.toFixed(2)}`;
                                          })()}
                                        </div>
                                      )}
                                    </div>
                                  </td>
                                )}
                                {!hiddenPredefinedCols.override_total && (() => {
                                  const overrideType = overrideTypes[boqItem.id] ?? globalOverrideType ?? "value";
                                  const overrideInputVal = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
                                  const displayQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));
                                  const systemTotal = rateSqft * displayQty;

                                  let effectiveOverrideRate = 0;
                                  if (overrideType === "percentage") {
                                    effectiveOverrideRate = rateSqft * overrideInputVal / 100;
                                  } else {
                                    effectiveOverrideRate = overrideInputVal;
                                  }
                                  const markupTotal = effectiveOverrideRate * displayQty;
                                  // % mode: adds markup on top. ₹ mode: replaces rate entirely.
                                  const rawVal = overrideInputVal !== 0
                                    ? (overrideType === "percentage" ? (systemTotal + markupTotal) : markupTotal)
                                    : systemTotal;

                                  // Override Total should always be >= System Total. If an
                                  // override (typically a flat ₹ replace) drives it below the
                                  // system total, flag the cell in red so it's caught immediately.
                                  const isBelowSystemTotal = rawVal < systemTotal;

                                  return (
                                    <td
                                      className={`border-r px-2 py-1.5 text-right font-semibold align-middle text-[10px] w-32 ${isBelowSystemTotal
                                        ? "bg-red-50 text-red-600"
                                        : "text-gray-800 bg-gray-50"
                                        }`}
                                      title={isBelowSystemTotal ? "Override Total is lower than System Total" : undefined}
                                    >
                                      ₹{(roundOff ? Math.round(rawVal) : rawVal).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                                    </td>
                                  );
                                })()}
                                {/* Custom columns */}
                                {(() => {
                                  const displayQty = getEffectiveQty(tableData, boqItem.id, productQuantities, productUnits, Number(currentStep11Items[0]?.qty || 0));
                                  const baseTotalValue = rateSqft * displayQty;

                                  // Calculate effective override rate based on type
                                  const overrideType = overrideTypes[boqItem.id] ?? globalOverrideType ?? "value";
                                  const overrideInputVal = parseFloat((overrideRates[boqItem.id] ?? globalOverrideValue) || "0") || 0;
                                  let effectiveOverrideRate = 0;
                                  if (overrideType === "percentage") {
                                    effectiveOverrideRate = rateSqft * overrideInputVal / 100;
                                  } else {
                                    effectiveOverrideRate = overrideInputVal;
                                  }
                                  const overrideRateForRender = roundOff ? Math.round(effectiveOverrideRate) : effectiveOverrideRate;
                                  const overrideMarkupTotalForRender = roundOff ? Math.round(overrideRateForRender * displayQty) : overrideRateForRender * displayQty;
                                  // % mode: adds markup on top. ₹ mode: replaces rate entirely.
                                  const overrideTotalValForRender = overrideInputVal !== 0
                                    ? (overrideType === "percentage" ? (baseTotalValue + overrideMarkupTotalForRender) : overrideMarkupTotalForRender)
                                    : baseTotalValue;

                                  let itemRunningTotal = overrideTotalValForRender;
                                  let accumulator = 0;
                                  const rowCalculatedValues: { [colName: string]: number } = {};

                                  // Calculate ALL columns first to ensure math remains correct even if some are hidden
                                  const allCells = allCols.map((col, idx) => {
                                    let valNum = 0;
                                    let isTotalColumn = col.isTotal;

                                    if (isTotalColumn) {
                                      itemRunningTotal += accumulator;
                                      accumulator = 0;
                                      rowCalculatedValues[col.name] = itemRunningTotal;
                                      valNum = itemRunningTotal;
                                    } else {
                                      const itemColList = customColumns[boqItem.id] || [];
                                      const itemCol = itemColList.find((c: any) => c.name === col.name) || col;
                                      const baseSource = (itemCol as any).baseSource;
                                      const currentBaseSource = baseSource || "Total Value (₹)";
                                      const isCalculated = currentBaseSource && currentBaseSource !== "manual";

                                      if (isCalculated) {
                                        const _ctx: SrcCtx = {
                                          totalVal: baseTotalValue, rate: rateSqft, qty: displayQty,
                                          overrideRate: overrideRateForRender, overrideTotal: overrideTotalValForRender,
                                          rowCalc: rowCalculatedValues, customVals: customColumnValues[boqItem.id]?.[0] || {},
                                        };
                                        const baseVal = resolveSource(baseSource, _ctx);
                                        const multiplierSource = (itemCol as any).multiplierSource || "manual";
                                        const manualMultiplier = (itemCol as any).percentageValue || 0;
                                        const operator = (itemCol as any).operator || "%";
                                        const multiplierVal = multiplierSource === "manual" ? manualMultiplier : resolveSource(multiplierSource, _ctx);
                                        valNum = applyOperator(baseVal, multiplierVal, operator);
                                      } else {
                                        valNum = parseFloat(customColumnValues[boqItem.id]?.[0]?.[col.name] || "0") || 0;
                                      }

                                      rowCalculatedValues[col.name] = valNum;
                                      accumulator += valNum;
                                    }

                                    if (col.hideColumn) return null;

                                    // Render the cell only if not hidden
                                    if (isTotalColumn) {
                                      return (
                                        <td key={`${col.name}-${idx}`} className={`border-r px-2 py-1.5 text-right font-semibold text-green-900 bg-green-100/40 text-[10px] ${getIsModified(boqItem.id, "columns", col.name) ? "text-[#1E3A8A] font-extrabold bg-[#EFF6FF] border-2 border-[#93C5FD] ring-2 ring-[#BFDBFE]" : ""}`}>
                                          ₹{(roundOff ? Math.round(valNum) : valNum).toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                                        </td>
                                      );
                                    } else {
                                      const itemColList = customColumns[boqItem.id] || [];
                                      const itemCol = itemColList.find((c: any) => c.name === col.name) || col;
                                      const savedVal = customColumnValues[boqItem.id]?.[0]?.[col.name];
                                      const currentBaseSource = (itemCol as any).baseSource || "Total Value (₹)";
                                      const isCalculated = currentBaseSource && currentBaseSource !== "manual";

                                      const displayVal = isCalculated
                                        ? (roundOff ? Math.round(valNum).toString() : valNum.toFixed(2))
                                        : ((savedVal !== undefined && savedVal !== null && savedVal !== "") ? String(savedVal) : "");
                                      const itemMultiplier = (itemCol as any).percentageValue || 0;
                                      const itemOp = (itemCol as any).operator || "%";

                                      return (
                                        <td
                                          key={`${col.name}-${idx}`}
                                          className={`border-r px-2 py-1 relative group/cell align-middle text-[11px] min-w-[180px] ${isSupplyLabourExceeding(customColumns[boqItem.id] || [], col.name)
                                            ? "bg-red-200 text-red-900 border-2 border-red-400"
                                            : getIsModified(boqItem.id, "columns", col.name) ? "bg-[#EFF6FF] text-[#1E3A8A] font-extrabold border-2 border-[#93C5FD] ring-2 ring-[#BFDBFE]" : "bg-transparent"
                                            }`}
                                          title={getIsModified(boqItem.id, "columns", col.name) ? "Modified from Template" : ""}
                                          onDoubleClick={() => {
                                            if (!isVersionSubmitted) {
                                              setActiveFormulaCell({ itemId: boqItem.id, colName: col.name });
                                            }
                                          }}
                                        >
                                          <div className="flex flex-col h-full min-h-[45px] justify-between">
                                            <div className={cn("absolute left-1 top-1 z-20 transition-all", activeFormulaCell?.itemId === boqItem.id && activeFormulaCell?.colName === col.name ? "pointer-events-auto opacity-100" : "pointer-events-none group-hover/cell:pointer-events-auto focus-within:pointer-events-auto")}>
                                              <div className={cn("flex items-center gap-1 transition-opacity bg-white/95 p-1 rounded-md shadow-md border border-purple-200", activeFormulaCell?.itemId === boqItem.id && activeFormulaCell?.colName === col.name ? "opacity-100" : "opacity-0 group-hover/cell:opacity-100 focus-within:opacity-100")}>
                                                <select
                                                  className="bg-white border border-purple-300 rounded text-[10px] font-semibold text-purple-700 outline-none h-6 px-1 cursor-pointer"
                                                  value={(itemCol as any).multiplierSource || "manual"}
                                                  disabled={isVersionSubmitted}
                                                  onChange={(e) => {
                                                    handleItemCalculation(boqItem.id, col.name, itemMultiplier, itemOp, e.target.value);
                                                  }}
                                                  onKeyDown={(e) => {
                                                    if (e.key === "Enter") {
                                                      setActiveFormulaCell(null);
                                                      saveItemLayout(boqItem.id);
                                                    }
                                                  }}
                                                >
                                                  <option value="manual">Val</option>
                                                  <option value="Rate / Unit">I: Rate</option>
                                                  <option value="Unit">G: Unit</option>
                                                  <option value="Qty">H: Qty</option>
                                                  <option value="Total Value (₹)">J: Total</option>
                                                  <option value="Override Rate">K: O.Rate</option>
                                                  <option value="Override Total">L: O.Total</option>
                                                  {allCols.filter(c => c.name !== col.name).map((c) => {
                                                    const visibleCols = allCols.filter(vc => !vc.hideColumn);
                                                    const vIdx = visibleCols.findIndex(vc => vc.name === c.name);
                                                    return (
                                                      <option key={c.name} value={c.name}>
                                                        {getExcelColumnName(vIdx + 12)}: {c.name.substring(0, 8)}
                                                      </option>
                                                    );
                                                  })}
                                                </select>

                                                <select
                                                  className="bg-white border border-purple-300 rounded text-[10px] font-semibold text-purple-700 outline-none h-6 px-1 cursor-pointer"
                                                  value={(itemCol as any).baseSource || "Total Value (₹)"}
                                                  disabled={isVersionSubmitted}
                                                  onChange={(e) => {
                                                    handleItemCalculation(boqItem.id, col.name, itemMultiplier, itemOp, (itemCol as any).multiplierSource || "manual", e.target.value);
                                                  }}
                                                  onKeyDown={(e) => {
                                                    if (e.key === "Enter") {
                                                      setActiveFormulaCell(null);
                                                      saveItemLayout(boqItem.id);
                                                    }
                                                  }}
                                                >
                                                  <option value="manual">Fixed Value</option>
                                                  <option value="Total Value (₹)">J: Total</option>

                                                  <option value="Rate / Unit">I: Rate</option>
                                                  <option value="Qty">H: Qty</option>
                                                  <option value="Override Rate">K: O.Rate</option>
                                                  <option value="Override Total">L: O.Total</option>
                                                  {allCols.filter(c => c.name !== col.name).map((c) => {
                                                    const visibleCols = allCols.filter(vc => !vc.hideColumn);
                                                    const vIdx = visibleCols.findIndex(vc => vc.name === c.name);
                                                    return (
                                                      <option key={c.name} value={c.name}>
                                                        {getExcelColumnName(vIdx + 12)}: {c.name.substring(0, 8)}
                                                      </option>
                                                    );
                                                  })}
                                                </select>

                                                {((itemCol as any).multiplierSource || "manual") === "manual" && (
                                                  <input
                                                    type="number"
                                                    className="w-16 focus:w-20 h-6 focus:h-7 bg-white border border-purple-400 focus:border-2 focus:border-purple-600 rounded-md px-1.5 text-[11px] font-semibold text-purple-800 outline-none text-right shadow-sm focus:ring-1 ring-purple-600/30 transition-all duration-150 ease-out focus:relative focus:z-30"
                                                    value={itemMultiplier}
                                                    disabled={isVersionSubmitted}
                                                    onFocus={(e) => {
                                                      if (!e.currentTarget.dataset.origVal) {
                                                        e.currentTarget.dataset.origVal = itemMultiplier.toString();
                                                      }
                                                    }}
                                                    onBlur={(e) => {
                                                      const oldVal = parseFloat(e.currentTarget.dataset.origVal || "0") || 0;
                                                      const newVal = parseFloat(e.target.value) || 0;
                                                      if (activeVersionId && oldVal !== newVal) {
                                                        let td2 = boqItem.table_data || {};
                                                        if (typeof td2 === "string") try { td2 = JSON.parse(td2); } catch { td2 = {}; }
                                                        const resolvedItemName = td2.product_name || boqItem.estimator || "Unknown Item";
                                                        apiFetch(`/api/boq-versions/${activeVersionId}/log-field-change`, {
                                                          method: "POST", headers: { "Content-Type": "application/json" },
                                                          body: JSON.stringify({ field: `${col.name} (VAL %)`, oldValue: oldVal, newValue: newVal, itemName: resolvedItemName, itemId: boqItem.id })
                                                        }).catch(() => { });
                                                      }
                                                      e.currentTarget.removeAttribute('data-orig-val');
                                                    }}
                                                    onWheel={(e) => e.currentTarget.blur()}
                                                    onChange={(e) => {
                                                      const newVal = parseFloat(e.target.value) || 0;
                                                      handleItemCalculation(boqItem.id, col.name, newVal, itemOp, (itemCol as any).multiplierSource || "manual", (itemCol as any).baseSource || "Total Value (₹)");
                                                    }}
                                                    onKeyDown={(e) => {
                                                      if (e.key === "Enter") {
                                                        setActiveFormulaCell(null);
                                                        saveItemLayout(boqItem.id);
                                                      }
                                                    }}
                                                  />
                                                )}

                                                <select
                                                  className="bg-white border border-purple-300 rounded text-[10px] font-semibold text-purple-700 outline-none h-6 px-1 cursor-pointer"
                                                  value={itemOp}
                                                  disabled={isVersionSubmitted}
                                                  onChange={(e) => {
                                                    handleItemCalculation(boqItem.id, col.name, itemMultiplier, e.target.value, (itemCol as any).multiplierSource || "manual", (itemCol as any).baseSource || "Total Value (₹)");
                                                  }}
                                                  onKeyDown={(e) => {
                                                    if (e.key === "Enter") {
                                                      setActiveFormulaCell(null);
                                                      saveItemLayout(boqItem.id);
                                                    }
                                                  }}
                                                >
                                                  <option value="%">%</option>
                                                  <option value="*">×</option>
                                                  <option value="/">÷</option>
                                                  <option value="+">+</option>
                                                </select>

                                                {/* Rate History icon — lives inside the hover overlay so it's always clickable */}
                                                {(() => {
                                                  const lower = col.name.toLowerCase();
                                                  const isRateCol = lower.includes("rate") && (lower.includes("supply") || lower.includes("labour") || lower.includes("install") || lower.includes("labor"));
                                                  const prodId = tableData.product_id || tableData.material_id;
                                                  if (isRateCol && prodId) {
                                                    return (
                                                      <RateSuggestionPopover
                                                        productId={prodId}
                                                        columnName={col.name}
                                                        onSelect={(val) => {
                                                          // 1. Switch to Fixed Value mode
                                                          const itemColList = customColumns[boqItem.id] || [];
                                                          const targetCol = itemColList.find((c: any) => c.name === col.name) || col;
                                                          const updatedCol = { ...targetCol, baseSource: 'manual', multiplierSource: 'manual', percentageValue: 0 };
                                                          const nextCols = itemColList.some((c: any) => c.name === col.name)
                                                            ? itemColList.map((c: any) => c.name === col.name ? updatedCol : c)
                                                            : [...itemColList, updatedCol];
                                                          setCustomColumns(prev => ({ ...prev, [boqItem.id]: nextCols }));

                                                          // 2. Set the value
                                                          const nextVals = {
                                                            ...customColumnValues[boqItem.id],
                                                            0: { ...(customColumnValues[boqItem.id]?.[0] || {}), [col.name]: val }
                                                          };
                                                          setCustomColumnValues(prev => ({ ...prev, [boqItem.id]: nextVals }));

                                                          // 3. Mark as from history
                                                          setHistoryUsedFields(prev => ({
                                                            ...prev,
                                                            [boqItem.id]: { ...(prev[boqItem.id] || {}), [col.name]: true }
                                                          }));

                                                          // 4. Save & notify
                                                          saveItemLayout(boqItem.id, nextCols, nextVals);
                                                          toast({ title: "Rate Applied", description: `${col.name} set to ₹${val} from history.` });
                                                        }}
                                                        triggerClassName="p-1 rounded bg-blue-100 hover:bg-blue-200 border border-blue-300 text-blue-600 hover:text-blue-800 transition-colors"
                                                      />
                                                    );
                                                  }
                                                  return null;
                                                })()}
                                              </div>
                                            </div>

                                            <div className="flex items-center">
                                              <input
                                                type="number"
                                                disabled={isVersionSubmitted || isCalculated}
                                                value={displayVal}
                                                onWheel={(e) => e.currentTarget.blur()}
                                                onChange={e => setCustomColumnValues(prev => ({
                                                  ...prev,
                                                  [boqItem.id]: {
                                                    ...prev[boqItem.id],
                                                    0: { ...(prev[boqItem.id]?.[0] || {}), [col.name]: e.target.value }
                                                  }
                                                }))}
                                                onBlur={() => {
                                                  const oldColVal = tableData.finalize_column_values?.[0]?.[col.name] ?? "";
                                                  const newColVal = customColumnValues[boqItem.id]?.[0]?.[col.name] ?? "";
                                                  saveItemLayout(boqItem.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                                                    String(oldColVal) !== String(newColVal) ? { field: col.name, oldValue: oldColVal, newValue: newColVal } : undefined);
                                                }}
                                                className={`w-full h-7 focus:h-8 border border-transparent focus:border-2 focus:border-blue-500 rounded px-1 py-0.5 text-[11px] focus:text-[13px] outline-none bg-transparent focus:bg-white text-right font-bold transition-all duration-150 ease-out focus:relative focus:z-30 focus:shadow-md ${historyUsedFields[boqItem.id]?.[col.name] ? 'text-blue-700' : 'text-gray-800'
                                                  }`}
                                                placeholder="0.00"
                                              />
                                            </div>

                                            {/* History used badge + Reset button */}
                                            {historyUsedFields[boqItem.id]?.[col.name] && (
                                              <div className="flex items-center justify-end gap-1 mt-0.5">
                                                <span className="text-[8px] font-bold text-blue-500 uppercase tracking-tight bg-blue-50 border border-blue-200 rounded px-1 py-0.5 leading-none">📋 History</span>
                                                <button
                                                  title="Reset to formula / clear history value"
                                                  className="text-[8px] font-bold text-red-400 hover:text-red-600 uppercase tracking-tight bg-red-50 border border-red-200 rounded px-1 py-0.5 leading-none transition-colors"
                                                  onClick={() => {
                                                    // Switch back to Total Value formula
                                                    const itemColList = customColumns[boqItem.id] || [];
                                                    const targetCol = itemColList.find((c: any) => c.name === col.name) || col;
                                                    const updatedCol = { ...targetCol, baseSource: 'Total Value (₹)', multiplierSource: 'manual', percentageValue: 0 };
                                                    const nextCols = itemColList.some((c: any) => c.name === col.name)
                                                      ? itemColList.map((c: any) => c.name === col.name ? updatedCol : c)
                                                      : [...itemColList, updatedCol];
                                                    setCustomColumns(prev => ({ ...prev, [boqItem.id]: nextCols }));

                                                    // Clear the value
                                                    const nextVals = {
                                                      ...customColumnValues[boqItem.id],
                                                      0: { ...(customColumnValues[boqItem.id]?.[0] || {}), [col.name]: '' }
                                                    };
                                                    setCustomColumnValues(prev => ({ ...prev, [boqItem.id]: nextVals }));

                                                    // Remove history flag
                                                    setHistoryUsedFields(prev => {
                                                      const next = { ...prev };
                                                      if (next[boqItem.id]) {
                                                        const cols = { ...next[boqItem.id] };
                                                        delete cols[col.name];
                                                        next[boqItem.id] = cols;
                                                      }
                                                      return next;
                                                    });

                                                    saveItemLayout(boqItem.id, nextCols, nextVals);
                                                    toast({ title: "Reset", description: `${col.name} reverted to formula.` });
                                                  }}
                                                >↩ Reset</button>
                                              </div>
                                            )}
                                            {/* Row-level badges removed per user request */}
                                          </div>
                                        </td>
                                      );
                                    }
                                  });

                                  return allCells;
                                })()}
                              </Reorder.Item>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </Reorder.Group>
                    {showColumnTotals && (
                      <tfoot>
                        <tr className="bg-gray-50 border-t-2 border-gray-300 font-bold group">
                          {!hiddenPredefinedCols.sno && (
                            <td
                              style={{ left: 0 }}
                              className="sticky border-r bg-gray-100 z-20 col-grip col-grip-sticky"
                            />
                          )}
                          {!hiddenPredefinedCols.sno && (
                            <td
                              style={{ left: gripWidth }}
                              className="sticky border-r text-center text-xs text-gray-400 bg-gray-100 z-20 col-sno col-sno-sticky"
                            >
                              ∑
                            </td>
                          )}
                          {!hiddenPredefinedCols.product && (
                            <td
                              style={{ left: hiddenPredefinedCols.sno ? 0 : gripWidth + snoWidth }}
                              className="sticky border-r px-2 py-1.5 font-bold text-gray-800 relative text-[11px] bg-gray-50 z-20 col-product col-product-sticky"
                            >
                              COLUMN TOTALS
                              <button
                                onClick={() => setShowColumnTotals(false)}
                                className="absolute left-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity text-red-400 hover:text-red-600"
                                title="Hide Column Totals"
                              >
                                <Trash2 size={12} />
                              </button>
                            </td>
                          )}
                          {!hiddenPredefinedCols.description && (
                            <td className="border-r px-4 py-3 text-right font-semibold text-gray-600 bg-gray-50/50 col-description">
                              {/* Description total - empty */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.hsn && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-600 bg-gray-50/50 text-[11px] col-hsn">
                              {/* HSN Total - empty */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.sac && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-600 bg-gray-50/50 text-[11px] col-sac">
                              {/* SAC Total - empty */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.rate && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-600 bg-gray-50/50 text-[11px] col-rate">
                              ₹{calculatedColumnTotals.totalRateSum.toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                            </td>
                          )}
                          {!hiddenPredefinedCols.unit && (
                            <td className="border-r px-4 py-3 text-right font-semibold text-gray-600 bg-gray-50/50 col-unit">
                              {/* Unit Total - empty */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.qty && (
                            <td className="border-r px-4 py-3 text-right font-semibold text-gray-600 bg-gray-50/50 col-qty">
                              {/* Qty Total intentionally left empty per user request */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.system_total && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-800 bg-gray-50 group/total relative text-[11px] col-system_total">
                              {!hideSystemTotalFooter ? (
                                <>
                                  ₹{calculatedColumnTotals.totalValueSum.toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                                  <button
                                    onClick={() => handleSetSystemTotalVisibility(false)}
                                    className="absolute left-1 top-1/2 -translate-y-1/2 opacity-0 group-hover/total:opacity-100 transition-opacity text-red-400 hover:text-red-600"
                                    title="Hide System Total"
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </>
                              ) : (
                                <button
                                  onClick={() => handleSetSystemTotalVisibility(true)}
                                  className="text-gray-700 hover:text-gray-900 text-[10px] font-bold uppercase transition-colors"
                                >
                                  + Restore Total
                                </button>
                              )}
                            </td>
                          )}
                          {!hiddenPredefinedCols.override_rate && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-600 bg-gray-50 text-[11px] col-override_rate">
                              {/* Override Rate total - empty */}
                            </td>
                          )}
                          {!hiddenPredefinedCols.override_total && (
                            <td className="border-r px-2 py-1.5 text-right font-semibold text-gray-800 bg-gray-50 text-[11px] col-override_total">
                              ₹{calculatedColumnTotals.overrideTotalSum.toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                            </td>
                          )}
                          {allCols.map((col, realIdx) => {
                            if (col.hideColumn) return null;
                            return (
                              <td
                                key={`total-${realIdx}`}
                                className={`border-r px-2 py-1.5 text-right font-semibold group/total relative text-[11px] text-gray-800 bg-gray-50 col-${col.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`}
                              >
                                {!col.hideTotal ? (
                                  <>
                                    ₹{calculatedColumnTotals.totals[realIdx].toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                                    <button
                                      onClick={() => handleToggleColumnTotalVisibility(col.name, true)}
                                      className="absolute left-1 top-1/2 -translate-y-1/2 opacity-0 group-hover/total:opacity-100 transition-opacity text-red-400 hover:text-red-600"
                                      title="Hide Column Total"
                                    >
                                      <Trash2 size={12} />
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    onClick={() => handleToggleColumnTotalVisibility(col.name, false)}
                                    className="text-gray-700 hover:text-gray-900 text-[10px] font-bold uppercase transition-colors"
                                  >
                                    + Restore
                                  </button>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              </Card>
            )}

            {boqItems.length > 0 && showColumnTotals && (
              <div className="flex flex-col lg:flex-row gap-4 pt-4">
                {/* Terms and Conditions Section */}
                <div className="flex-1 min-w-[300px]">
                  <Card className="bg-gray-50/50 border-gray-200">
                    <CardHeader className="py-2 px-4 border-b">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-500">Global Terms & Conditions</span>
                        <span className="text-[9px] text-gray-400 font-medium italic">(Applied to all projects)</span>
                      </div>
                    </CardHeader>
                    <CardContent className="p-0">
                      <textarea
                        className="w-full min-h-[100px] p-4 bg-transparent outline-none text-[12px] text-gray-700 leading-relaxed scrollbar-hide resize-y"
                        placeholder="Enter terms and conditions here..."
                        value={termsAndConditions}
                        onChange={(e) => handleUpdateTermsAndConditions(e.target.value)}
                      />
                    </CardContent>
                  </Card>

                  {/* Bottom Pagination Navigation */}
                  {totalPages > 1 && (
                    <div className="mt-4 py-3 px-6 bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col md:flex-row items-center justify-between gap-4">
                      <div className="flex items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-8 p-0"
                          onClick={() => setCurrentPage(1)}
                          disabled={currentPage === 1}
                        >
                          <ChevronLeft className="h-4 w-4" />
                          <ChevronLeft className="h-4 w-4 -ml-2" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-8 p-0"
                          onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                          disabled={currentPage === 1}
                        >
                          <ChevronLeft className="h-4 w-4" />
                        </Button>

                        <div className="flex items-center gap-1 mx-2">
                          {Array.from({ length: Math.min(5, totalPages) }).map((_, i) => {
                            let pageNum = 1;
                            if (totalPages <= 5) pageNum = i + 1;
                            else if (currentPage <= 3) pageNum = i + 1;
                            else if (currentPage >= totalPages - 2) pageNum = totalPages - 4 + i;
                            else pageNum = currentPage - 2 + i;

                            if (pageNum <= 0 || pageNum > totalPages) return null;

                            return (
                              <Button
                                key={pageNum}
                                variant={currentPage === pageNum ? "default" : "outline"}
                                size="sm"
                                className={cn(
                                  "h-8 min-w-[32px] px-2 text-[11px] font-bold",
                                  currentPage === pageNum ? "bg-blue-600 hover:bg-blue-700" : ""
                                )}
                                onClick={() => setCurrentPage(pageNum)}
                              >
                                {pageNum}
                              </Button>
                            );
                          })}
                        </div>

                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-8 p-0"
                          onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                          disabled={currentPage === totalPages}
                        >
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 w-8 p-0"
                          onClick={() => setCurrentPage(totalPages)}
                          disabled={currentPage === totalPages}
                        >
                          <ChevronRight className="h-4 w-4" />
                          <ChevronRight className="h-4 w-4 -ml-2" />
                        </Button>
                      </div>

                      <div className="text-[11px] font-bold text-slate-500 uppercase tracking-tight">
                        Page <span className="text-blue-600 font-black">{currentPage}</span> of {totalPages}
                      </div>
                    </div>
                  )}

                </div>

                {/* Grand Total Section */}
                <div className="flex flex-col items-end">
                  {/* Optional temporary Discount (view-only; not saved) */}
                  <div className="w-full lg:w-auto min-w-[500px] mb-2 bg-amber-50 border border-amber-200 rounded-lg px-4 py-2 flex flex-wrap items-center gap-3" data-testid="discount-box">
                    <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-amber-700">Discount (optional)</span>
                    <select
                      value={discountType}
                      onChange={(e) => { setDiscountType(e.target.value as "percent" | "fixed"); setDiscountInput(""); }}
                      className="h-8 text-xs border border-amber-200 rounded px-2 bg-white"
                      data-testid="discount-type"
                    >
                      <option value="percent">Percentage (%)</option>
                      <option value="fixed">Fixed Amount (₹)</option>
                    </select>
                    <Input
                      type="number"
                      min={0}
                      value={discountInput}
                      onChange={(e) => setDiscountInput(e.target.value)}
                      placeholder={discountType === "percent" ? "0 – 100" : "Amount"}
                      className={`h-8 w-28 text-xs bg-white ${discountState.error ? "border-red-400" : "border-amber-200"}`}
                      data-testid="discount-value"
                    />
                    {discountInput !== "" && (
                      <button type="button" onClick={() => setDiscountInput("")} className="text-xs text-amber-700 hover:text-amber-900" title="Clear discount">Clear</button>
                    )}
                    {discountState.error && <span className="text-[11px] text-red-600">{discountState.error}</span>}
                    {discountState.active && (
                      <span className="ml-auto text-[11px] font-semibold text-amber-700" data-testid="discount-amount">
                        Discount: − {fmtMoney(discountAmount)}
                      </span>
                    )}
                  </div>
                  <div className="bg-gray-800 text-white rounded-lg px-4 py-3 flex items-center gap-8 shadow-lg group relative border border-gray-700 w-full lg:w-auto min-w-[500px]">
                    <button
                      onClick={() => setShowColumnTotals(false)}
                      className="absolute -left-2 -top-2 bg-red-500 text-white rounded-full p-1 opacity-0 group-hover/total:opacity-100 transition-opacity shadow-md hover:bg-red-600 z-10"
                      title="Hide Grand Total"
                    >
                      <Trash2 size={12} />
                    </button>

                    <div className="flex flex-col gap-1 flex-1">
                      <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Grand Total Source</span>
                      <Select value={grandTotalColumn} onValueChange={handleSetGrandTotalColumn}>
                        <SelectTrigger className="h-8 bg-gray-700/50 border-gray-600 text-white text-[11px] font-semibold w-full">
                          <SelectValue placeholder="Select summary column" />
                        </SelectTrigger>
                        <SelectContent className="bg-gray-800 text-white border-gray-700 max-h-[300px] overflow-y-auto">
                          <SelectItem value="Total Value (₹)">Standard Total</SelectItem>
                          <SelectItem value="Override Total">Override Total</SelectItem>
                          {allCols.map(col => (
                            <SelectItem key={col.name} value={col.name}>{col.name}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="h-10 w-[1px] bg-gray-600/50 mx-2" />

                    <div className="flex flex-col items-end min-w-[150px]">
                      <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-green-400/80 mb-1">
                        {grandTotalColumn === "Total Value (₹)" ? "Base Grand Total" :
                          grandTotalColumn === "Override Total" ? "Override Grand Total" :
                            `${grandTotalColumn} Total`}{discountState.active ? " (After Discount)" : ""}
                      </span>
                      {discountState.active && (
                        <span className="text-[11px] text-gray-400 line-through font-mono" data-testid="pre-discount-total">
                          {fmtMoney(currentProjectValue)}
                        </span>
                      )}
                      <span className="text-2xl font-black text-green-400 font-mono tracking-tighter" data-testid="payable-total">
                        ₹{payableAfterDiscount.toLocaleString(undefined, { minimumFractionDigits: roundOff ? 0 : 2, maximumFractionDigits: roundOff ? 0 : 2 })}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Action Buttons */}
        {
          selectedProjectId && activeVersionId && (
            <Card>
              <CardContent className="space-y-3 pt-6">
                {isVersionSubmitted ? (
                  <div className="bg-yellow-50 border border-yellow-200 rounded p-4 text-sm text-yellow-800">
                    <strong>This version is locked.</strong> Submit a new version
                    to make edits.
                  </div>
                ) : null}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <Button
                    onClick={handleSaveProject}
                    variant="outline"
                    disabled={isVersionSubmitted || Object.keys(editedFields).length === 0}
                  >
                    Save Draft
                  </Button>

                  {isFinanceTeam && (
                    <Button
                      onClick={handleFinanceSubmitForApproval}
                      className="bg-orange-600 hover:bg-orange-700 text-white font-bold"
                      disabled={isVersionSubmitted || boqItems.length === 0 || hasPendingRateAmendments}
                      title={hasPendingRateAmendments ? "Cannot submit: There are pending rate amendments that must be approved first." : undefined}
                    >
                      Submit for Approval
                    </Button>
                  )}

                  {!isFinanceTeam && (
                    <Button
                      onClick={handleSubmitVersion}
                      variant="default"
                      disabled={isVersionSubmitted || boqItems.length === 0 || hasPendingRateAmendments}
                      title={hasPendingRateAmendments ? "Cannot lock: There are pending rate amendments that must be approved first." : undefined}
                    >
                      Lock Version
                    </Button>
                  )}

                  {isVersionSubmitted && user?.role === 'admin' && (
                    <Button
                      onClick={async () => {
                        if (!activeVersionId) return;

                        if (activeVersion?.type === 'bom') {
                          try {
                            await apiFetch(`/api/global-settings/finalize_lock_${activeVersionId}`, {
                              method: "PUT",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ value: false })
                            });
                            setBomFinalizeLocked(false);
                            toast({ title: "Success", description: "BOM version unlocked in Finalize BOQ" });
                          } catch (err) {
                            console.error("Failed to unlock BOM version in Finalize BOQ:", err);
                            toast({ title: "Error", description: "Failed to unlock BOM version", variant: "destructive" });
                          }
                          return;
                        }

                        if (!confirm("Are you sure you want to request an edit for this version? This will require admin approval.")) return;
                        try {
                          await apiFetch(`/api/boq-versions/${activeVersionId}/request-edit`, {
                            method: "POST"
                          });

                          const [bomResp, boqResp] = await Promise.all([
                            apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=bom`),
                            apiFetch(`/api/boq-versions/${encodeURIComponent(selectedProjectId!)}?type=boq`)
                          ]);
                          if (bomResp.ok) setBomVersions((await bomResp.json()).versions || []);
                          if (boqResp.ok) setBoqVersions((await boqResp.json()).versions || []);

                          toast({
                            title: "Success",
                            description: "Edit request submitted successfully",
                          });
                        } catch (err) {
                          console.error("Failed to request edit:", err);
                          toast({
                            title: "Error",
                            description: "Failed to request edit",
                            variant: "destructive",
                          });
                        }
                      }}
                      variant="destructive"
                      className="bg-red-600 hover:bg-red-700 text-white font-bold"
                    >
                      <Unlock className="h-4 w-4 mr-2" /> Unlock Version
                    </Button>
                  )}

                  <Button
                    onClick={handleDownloadExcel}
                    variant="outline"
                    disabled={boqItems.length === 0 || (isFinanceTeam && !isApprovedForDownload(activeVersion))}
                  >
                    Download as Excel
                  </Button>
                  <Button
                    onClick={handleDownloadPdfOpenDialog}
                    variant="outline"
                    disabled={boqItems.length === 0 || (isFinanceTeam && !isApprovedForDownload(activeVersion))}
                  >
                    Download as PDF
                  </Button>
                </div>
              </CardContent>
            </Card>
          )
        }

        <BoqAnalysisDialog
          open={isAnalysisDialogOpen}
          onOpenChange={setIsAnalysisDialogOpen}
        />

        {/* Save Template Dialog */}
        <Dialog open={isSaveTemplateDialogOpen} onOpenChange={setIsSaveTemplateDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Save BOQ Template</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>Template Name</Label>
                <Input
                  placeholder="e.g., Standard Office Interior"
                  value={newTemplateName}
                  onChange={(e) => setNewTemplateName(e.target.value)}
                />
                <p className="text-xs text-gray-500">
                  This will save the current column names and formulas.
                </p>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsSaveTemplateDialogOpen(false)}>
                Cancel
              </Button>
              <Button onClick={handleSaveAsTemplate}>
                Save Template
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={isCopySettingsDialogOpen} onOpenChange={(open) => { if (!isCopyingSettings) { setIsCopySettingsDialogOpen(open); if (!open) setCopySettingsSourceVersionId(""); } }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Copy className="h-4 w-4 text-blue-600" />
                Copy BOQ Settings
              </DialogTitle>
              <DialogDescription>
                Copy the exact pricing/calculation settings — columns, percentage, margin, negotiation, rates, discounts, markups, and overrides — from another BOQ version into{" "}
                <strong>
                  BOQ C{filteredBoqVersions.find(v => v.id === selectedBoqVersionId)?.version_number ?? ""}
                </strong>
                . Values are copied exactly as saved; nothing is recalculated, reset, or defaulted.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Copy Settings From</Label>
                <Select value={copySettingsSourceVersionId} onValueChange={setCopySettingsSourceVersionId}>
                  <SelectTrigger className="bg-slate-50 border-slate-200 h-9">
                    <SelectValue placeholder="Select source BOQ version" />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    side="bottom"
                    align="start"
                    avoidCollisions={false}
                    sideOffset={4}
                    className="max-h-[200px] overflow-y-auto z-[100]"
                  >
                    {filteredBoqVersions
                      .filter(v => v.id !== selectedBoqVersionId)
                      .map((v) => (
                        <SelectItem value={v.id} key={v.id}>
                          <div className="flex items-center justify-between w-full gap-2">
                            <span>BOQ C{v.version_number} ({v.status})</span>
                            {v.is_last_final && <span className="bg-green-600 text-white text-[8px] h-3.5 px-1 rounded-sm leading-none uppercase font-bold shrink-0 flex items-center">Final</span>}
                          </div>
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              {copySettingsSourceVersionId && (
                (() => {
                  const src = filteredBoqVersions.find(v => v.id === copySettingsSourceVersionId);
                  const dst = filteredBoqVersions.find(v => v.id === selectedBoqVersionId);
                  if (!src) return null;
                  return (
                    <div className="text-xs bg-blue-50 border border-blue-100 rounded-lg p-3 text-blue-900 space-y-1">
                      <p>
                        <strong>Source:</strong> BOQ C{src.version_number} ({src.status}) — last updated {new Date(src.updated_at || src.created_at).toLocaleDateString()}
                      </p>
                      <p>
                        <strong>Target:</strong> BOQ C{dst?.version_number ?? ""} ({dst?.status})
                      </p>
                      <p className="text-blue-700">
                        This will overwrite the current settings on the target version's matching items. Item quantities, rates, units, and descriptions won't be touched.
                      </p>
                    </div>
                  );
                })()
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setIsCopySettingsDialogOpen(false); setCopySettingsSourceVersionId(""); }} disabled={isCopyingSettings}>
                Cancel
              </Button>
              <Button onClick={handleCopyBoqSettings} disabled={!copySettingsSourceVersionId || isCopyingSettings}>
                {isCopyingSettings ? "Copying..." : "Copy Settings"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* BOM View — compact floating panel showing every item from the
            linked BOM version, without navigating away from Finalize BOQ.
            Data is fetched fresh from the server each time it's opened, and
            quantities/units are read straight off each item's saved
            table_data — nothing here is recalculated, rounded, or
            substituted.
            NOTE: this is a plain `createPortal` div, NOT a Radix Dialog.
            Radix's DialogContent ships with a baked-in "zoom + slide to
            center" open/close animation that, once played, keeps overriding
            the `transform` used here for drag/resize — even overriding
            inline styles — which made the panel render permanently
            off-screen. A plain portaled div has no such animation to fight,
            so its position is always exactly what bomViewPos/bomViewSize say. */}
        {isBomViewOpen && createPortal(
          <div
            style={{
              position: "fixed",
              left: 16,   // pinned to the left edge (top-left corner)
              top: 64,    // just under the 48px sticky header
              transform: `translate(${bomViewPos.x}px, ${bomViewPos.y}px)`,
              width: bomViewSize.width,
              height: bomViewSize.height,
              maxWidth: "92vw",
              maxHeight: "90vh",
              zIndex: 9999,
            }}
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
          >
            {/* Drag handle header — click & drag anywhere on this bar to move the panel */}
            <div
              onMouseDown={handleBomViewDragStart}
              className="px-4 py-3 border-b border-slate-100 bg-slate-50/80 shrink-0 space-y-0.5 cursor-move select-none flex items-start justify-between"
            >
              <div>
                <div className="flex items-center gap-2 text-sm font-black uppercase tracking-wide text-slate-700">
                  <GripHorizontal className="h-3.5 w-3.5 text-slate-300 shrink-0" />
                  <Eye className="h-4 w-4 text-blue-600" />
                  BOM View
                  {linkedBomVersion && (
                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-600 border border-blue-100 leading-none normal-case">
                      V{linkedBomVersion.version_number} ({linkedBomVersion.status})
                    </span>
                  )}
                </div>
                <p className="text-[10px] text-slate-400 font-semibold pl-[22px]">
                  Items exactly as saved on the linked BOM version, in the same order as Finalize BOQ
                </p>
              </div>
              <div className="flex items-start gap-1 shrink-0">
                {/* Card size control — lets the user manage how big each item
                    card renders, separate from the panel's own drag-resize. */}
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  className="flex items-center rounded-md border border-slate-200 bg-white overflow-hidden -mt-1"
                >
                  {(["sm", "md", "lg"] as const).map((size) => (
                    <button
                      key={size}
                      onClick={() => setBomViewCardSize(size)}
                      title={size === "sm" ? "Compact" : size === "md" ? "Default" : "Large"}
                      className={cn(
                        "px-1.5 py-1 text-[9px] font-black uppercase leading-none",
                        bomViewCardSize === size
                          ? "bg-blue-600 text-white"
                          : "text-slate-400 hover:bg-slate-100"
                      )}
                    >
                      {size === "sm" ? "S" : size === "md" ? "M" : "L"}
                    </button>
                  ))}
                </div>
                <button
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    setIsBomViewOpen(false);
                    setBomViewPos({ x: 0, y: 0 });
                    setBomViewSize(BOM_VIEW_DEFAULT_SIZE);
                  }}
                  className="shrink-0 rounded-sm opacity-70 hover:opacity-100 hover:bg-slate-200/60 p-1 -mt-1"
                  title="Close"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-3 py-2.5 space-y-2 bg-white">
              {isBomViewLoading ? (
                <div className="py-10 text-center text-xs text-slate-400 font-semibold">Loading BOM items…</div>
              ) : sortedBomViewItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400 font-semibold">No items found on this BOM version.</div>
              ) : (
                sortedBomViewItems.map((rawItem: any, idx: number) => {
                  const td = typeof rawItem.table_data === "string"
                    ? (JSON.parse(rawItem.table_data || "{}") || {})
                    : (rawItem.table_data || {});

                  const { itemQty, itemRate, itemTotal } = getItemMetrics(td);
                  // Read the saved quantity directly — no live editing state
                  // from the currently open version is applied here.
                  const qty = getEffectiveQty(td, rawItem.id, {}, {}, itemQty);
                  const unit = td.finalize_unit || td.configBasis?.requiredUnitType || td.unit || "Sqft";
                  const name = td.product_name || td.name || "Unnamed Item";
                  const category = td.category_name || td.category || "";
                  const isCalculated = Array.isArray(td.step11_items) && td.step11_items.length > 0;
                  const sz = BOM_VIEW_CARD_SIZE_STYLES[bomViewCardSize];

                  return (
                    <div key={rawItem.id} className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">
                      {/* Row 1 — S.No, name, category, calc badge */}
                      <div className={cn("flex items-start gap-2", sz.rowPad)}>
                        <span className={cn("mt-0.5 shrink-0 px-1 rounded bg-slate-100 text-slate-500 font-black flex items-center justify-center", sz.sno)}>
                          {idx + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className={cn("font-bold text-slate-900 leading-tight truncate", sz.name)} title={name}>{name}</p>
                          {category && (
                            <p className={cn("text-slate-400 font-semibold uppercase tracking-wide truncate mt-0.5", sz.label)}>{category}</p>
                          )}
                        </div>
                        <span className={cn(
                          "shrink-0 mt-0.5 font-bold rounded-full uppercase leading-none",
                          sz.badge,
                          isCalculated ? "bg-purple-50 text-purple-600 border border-purple-100" : "bg-slate-100 text-slate-500 border border-slate-200"
                        )}>
                          {isCalculated ? "Calc" : "Manual"}
                        </span>
                      </div>

                      {/* Row 2 — clean separated stat grid: QTY · UNIT · RATE · TOTAL */}
                      <div className="grid grid-cols-4 border-t border-slate-100 bg-slate-50/60">
                        <div className={cn("border-r border-slate-100 flex flex-col items-center justify-center", sz.cellPad)}>
                          <span className={cn("font-bold text-slate-400 uppercase tracking-wide", sz.label)}>Qty</span>
                          <span className={cn("font-black text-green-600 leading-tight", sz.stat)}>{qty}</span>
                        </div>
                        <div className={cn("border-r border-slate-100 flex flex-col items-center justify-center", sz.cellPad)}>
                          <span className={cn("font-bold text-slate-400 uppercase tracking-wide", sz.label)}>Unit</span>
                          <span className={cn("font-black text-blue-600 leading-tight truncate max-w-full", sz.stat)}>{unit}</span>
                        </div>
                        <div className={cn("border-r border-slate-100 flex flex-col items-center justify-center", sz.cellPad)}>
                          <span className={cn("font-bold text-slate-400 uppercase tracking-wide", sz.label)}>Rate</span>
                          <span className={cn("font-black text-slate-800 leading-tight truncate max-w-full", sz.stat)}>
                            ₹{itemRate.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </span>
                        </div>
                        <div className={cn("flex flex-col items-center justify-center bg-blue-50/50", sz.cellPad)}>
                          <span className={cn("font-bold text-blue-400 uppercase tracking-wide", sz.label)}>Total</span>
                          <span className={cn("font-black text-blue-700 leading-tight truncate max-w-full", sz.stat)}>
                            ₹{itemTotal.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-4 py-2 border-t border-slate-100 bg-slate-50/80 shrink-0 flex items-center justify-between">
              <span className="text-[9px] text-slate-400 font-bold uppercase">{sortedBomViewItems.length} Item{sortedBomViewItems.length === 1 ? "" : "s"}</span>
              <button
                onClick={() => {
                  setIsBomViewOpen(false);
                  setBomViewPos({ x: 0, y: 0 });
                  setBomViewSize(BOM_VIEW_DEFAULT_SIZE);
                }}
                className="text-[10px] text-slate-500 font-bold hover:text-blue-600 uppercase"
              >
                Close
              </button>
            </div>

            {/* Resize handle — drag to make the panel bigger or smaller */}
            <div
              onMouseDown={handleBomViewResizeStart}
              className="absolute bottom-0 right-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-0.5 group"
              title="Drag to resize"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" className="text-slate-300 group-hover:text-blue-500">
                <circle cx="8" cy="2" r="1" fill="currentColor" />
                <circle cx="8" cy="5" r="1" fill="currentColor" />
                <circle cx="8" cy="8" r="1" fill="currentColor" />
                <circle cx="5" cy="5" r="1" fill="currentColor" />
                <circle cx="5" cy="8" r="1" fill="currentColor" />
                <circle cx="2" cy="8" r="1" fill="currentColor" />
              </svg>
            </div>
          </div>,
          document.body
        )}

        <Dialog open={showDisabledVersionsDialog} onOpenChange={setShowDisabledVersionsDialog}>
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <EyeOff className="h-5 w-5 text-amber-500" />
                Disabled BOM Versions
                {selectedProjectId && projects.find(p => p.id === selectedProjectId) && (
                  <span className="text-slate-400 text-xs font-normal ml-2">
                    — {projects.find(p => p.id === selectedProjectId)?.name}
                  </span>
                )}
              </DialogTitle>
              <DialogDescription>
                These approved versions have been hidden from the main selection for this project. You can restore them to make them active again.
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[400px] overflow-y-auto py-4">
              {bomVersions.filter(v => v.is_disabled).length === 0 ? (
                <div className="text-center py-8 text-slate-400 italic">
                  No disabled versions found.
                </div>
              ) : (
                <div className="space-y-2">
                  {bomVersions.filter(v => v.is_disabled).map((v) => (
                    <div key={v.id} className="flex items-center justify-between p-3 rounded-lg border border-slate-100 bg-slate-50/50 hover:bg-slate-50 transition-colors">
                      <div className="flex flex-col">
                        <span className="font-bold text-slate-900 text-sm">Version {v.version_number}</span>
                        <span className="text-[10px] text-slate-500 uppercase font-medium">Approved on {new Date(v.updated_at || v.created_at).toLocaleDateString()}</span>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs font-bold border-blue-200 text-blue-600 hover:bg-blue-50"
                        onClick={() => handleToggleVersionDisabled(v.id, false)}
                      >
                        <Eye className="h-3 w-3 mr-1.5" /> Restore
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setShowDisabledVersionsDialog(false)}>
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <DeleteConfirmationDialog
          isOpen={deleteConfirmOpen}
          onOpenChange={setDeleteConfirmOpen}
          onConfirm={deleteConfirmCallback}
          title={deleteConfirmTitle}
          itemName={deleteConfirmItem}
        />
      </div>

      <VersionCompareModal
        open={isCompareModalOpen}
        onOpenChange={setIsCompareModalOpen}
        projectId={selectedProjectId!}
        currentVersionId={activeVersionId || null}
        projects={projects}
      />

      <VersionHistoryModal
        isOpen={isHistoryModalOpen}
        onOpenChange={setIsHistoryModalOpen}
        versionId={historyModalVersionId}
        projectId={selectedProjectId}
        boqItems={boqItems}
        isAdmin={user?.role === 'admin'}
        projectName={selectedProject?.name}
        clientName={selectedProject?.client}
        onCompareClick={() => {
          setIsHistoryModalOpen(false);
          setIsCompareModalOpen(true);
        }}
      />

      {/* Load Override Rates History Dialog */}
      <Dialog open={isHistoryDialogOpen} onOpenChange={setIsHistoryDialogOpen}>
        <DialogContent className="sm:max-w-md bg-white border border-gray-200 shadow-xl rounded-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-slate-800 font-extrabold text-[16px] tracking-tight">
              <History className="h-5 w-5 text-blue-500 animate-spin-slow" />
              Load Override Rates History
            </DialogTitle>
            <DialogDescription className="text-slate-500 text-[12px] pt-1">
              Select a version of this project to import its rate overrides into your current workspace. All other manual column formulas and data will remain unchanged.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-[11px] font-black uppercase tracking-widest text-slate-500">Available Versions</label>
              <Select value={historyTargetVersionId} onValueChange={setHistoryTargetVersionId}>
                <SelectTrigger className="h-10 bg-white border-slate-200 text-slate-700 text-[12px] font-bold w-full rounded-lg shadow-sm focus:ring-blue-500 focus:border-blue-500">
                  <SelectValue placeholder="Select a version to load from" />
                </SelectTrigger>
                <SelectContent className="bg-white border-slate-200 max-h-[250px] overflow-y-auto">
                  {historyAvailableVersions.map((v) => (
                    <SelectItem key={v.id} value={v.id} className="text-slate-700 font-semibold text-[12px] py-2">
                      Version {v.version_number} ({v.status.replace('_', ' ').toUpperCase()}) — {new Date(v.updated_at || v.created_at).toLocaleDateString()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="ghost"
              onClick={() => setIsHistoryDialogOpen(false)}
              className="text-[12px] font-bold text-slate-600 hover:bg-slate-100 animate-transition"
            >
              Cancel
            </Button>
            <Button
              onClick={handleLoadOverrideFromSelectedVersion}
              disabled={!historyTargetVersionId}
              className="bg-blue-600 hover:bg-blue-700 text-white font-bold text-[12px] rounded-lg shadow px-4 py-2"
            >
              Load Overrides
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Finalize BOQ: standalone "Approvals" dialog (NEW) ────────────────
          Purely additive — renders the exact BOQ Approvals page (search,
          sort, status/date filter, tabs, bulk actions, full "View" preview
          with computed totals) via the shared <BoqApprovalsPanel />, the same
          component /admin/boq-approvals uses. Doesn't touch any existing
          Finalize BOQ dialog, table, or logic. */}
      <Dialog open={boqApprovalsQuickOpen} onOpenChange={setBoqApprovalsQuickOpen}>
        <DialogContent className="max-w-[95vw] w-[1400px] max-h-[90vh] overflow-y-auto">
          <BoqApprovalsPanel />
        </DialogContent>
      </Dialog>
    </Layout>
  );
}