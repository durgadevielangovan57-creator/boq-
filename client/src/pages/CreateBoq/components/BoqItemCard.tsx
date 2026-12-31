import { ceilQty } from "@shared/ceilQty";
import React, { useEffect, useState, useRef, useCallback, useMemo } from "react";
import type { TemplateLiveState } from "./templateSnapshot";
import { Reorder, useDragControls } from "framer-motion";
import { ChevronUp, ChevronDown, Loader2, CheckCircle2, XCircle, Lock, History, Clock, Briefcase, MapPin, IndianRupee, GripVertical, Search, ArrowUp, ArrowLeft, ArrowRight, ArrowDown, Plus, Trash2, Save, MessageSquare, Users, ChevronsUpDown, Check, X, RefreshCw, Star, Edit, Reply, AlertTriangle, FileText, Maximize2, Ruler, Percent, Copy, AlignLeft } from "lucide-react";
import { fuzzySearch, cn } from "@/lib/utils";
import { Layout } from "@/components/layout/Layout";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { useLocation } from "wouter";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { computeBoq, UnitType } from "@/lib/boqCalc";
import { getEstimatorTypeFromProduct } from "@/lib/estimatorUtils";
import ProductPicker from "@/components/ProductPicker";
import MaterialPicker from "@/components/MaterialPicker";
import Step11Preview from "@/components/Step11Preview";
import { BomSketchCompareDialog } from "@/components/BomSketchCompareDialog";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import * as XLSX from 'xlsx';
import { DeleteConfirmationDialog } from "../../../components/ui/DeleteConfirmationDialog";
import { ProductAnalysisDialog } from "@/components/ProductAnalysisDialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../../components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../../components/ui/table";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../../../components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover";
import { Textarea } from "../../../components/ui/textarea";
import { Checkbox } from "../../../components/ui/checkbox";
import { useData } from "../../../lib/store";
import { Project, BOMVersion, BOMItem, Product, Step11Item, BOMHistory, BOMComment, User, PROJECT_STATUSES, getProjectStatusMeta } from '../types';
import { parseTableData, parseImages, safeJson, VERSION_LABEL } from '../utils';
import { EditableHsnSac } from './EditableHsnSac';
import { BoqItemRow } from './BoqItemRow';
import { IndicateReasonDialog } from './IndicateReasonDialog';
import { SaveConfirmDialog, SaveAsWizardDialog, SaveUpdateQuantitiesPrompt, PendingManualItem } from './ManualItemSaveDialogs';
import { RichDescriptionEditor } from '@/components/RichDescription';
import { useProductClassification } from "../materialSubcategoryStore";

/**
 * Icon-only action button (medium size) with a small hover tooltip showing
 * the label. Used for the item action row (Amend rates, Analysis, Save as
 * template, Save, Save As, Comments, Delete).
 */
export function IconActionButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  active,
  tone = "slate",
  badge,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  tone?: "slate" | "blue" | "orange" | "emerald" | "indigo" | "red" | "purple";
  badge?: number;
}) {
  const toneClasses: Record<string, string> = {
    slate: "border-slate-300 bg-white text-slate-600 hover:bg-slate-50",
    blue: "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100",
    orange: "border-orange-300 bg-orange-100 text-orange-700 hover:bg-orange-200",
    emerald: "border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100",
    indigo: "border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100",
    red: "border-red-300 bg-red-50 text-red-600 hover:bg-red-100",
    purple: "border-purple-300 bg-purple-50 text-purple-700 hover:bg-purple-100",
  };
  return (
    <div className="relative group inline-flex">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className={cn(
          "h-8 w-8 flex items-center justify-center rounded-md border shadow-sm shrink-0 transition-colors disabled:opacity-40 disabled:cursor-not-allowed",
          active ? toneClasses.orange : toneClasses[tone]
        )}
      >
        <Icon className="h-4 w-4" />
        {!!badge && badge > 0 && (
          <span className="absolute -top-1.5 -right-1.5 bg-red-500 text-white text-[9px] rounded-full h-4 min-w-4 flex items-center justify-center px-1 font-bold shadow border border-white">
            {badge}
          </span>
        )}
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-20 mt-1.5 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-[11px] font-semibold text-white opacity-0 shadow-lg transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100"
      >
        {label}
      </span>
    </div>
  );
}

export const BoqItemCard = React.memo(function BoqItemCard({ boqItem, boqIdx, isVersionSubmitted, expandedProductIds, setExpandedProductIds, getEditedValue, updateEditedField, handleDeleteRow, handleFinalizeProduct, handleAddItem, loadBoqItemsAndEdits, setBoqItems, checkBudgetEarly, handleSaveProject, onCardDragStart, onCardDragOver, onCardDrop, isCardDragOver, mismatches, isCompactView, onSaveAsTemplate, editedFields, comments, users, currentUser, onAddComment, selectedVersionId, totalProducts, onProductOrdinalChange, itemCategoryFilter, bomButtonsEnabled, onAnalysis, onFocusProduct, allProductNames, onBomShopRateChangeSubmitted, bomShopRateRequests, manualItemRequests, onManualItemRequestSubmitted, refreshComments }: {
  boqItem: BOMItem; boqIdx: number; isVersionSubmitted: boolean;
  expandedProductIds: Set<string>; setExpandedProductIds: (fn: (p: Set<string>) => Set<string>) => void;
  getEditedValue: (k: string, f: string, v: any) => any;
  updateEditedField: (k: string, f: string, v: any) => void;
  handleDeleteRow: (id: string, td: any, idx: number, item?: any) => void;
  handleFinalizeProduct: (id: string) => void;
  handleAddItem: (id: string) => void;
  loadBoqItemsAndEdits: () => void;
  setBoqItems: React.Dispatch<React.SetStateAction<BOMItem[]>>;
  checkBudgetEarly: () => Promise<boolean>;
  handleSaveProject: () => Promise<void>;
  onCardDragStart?: (e: React.DragEvent) => void;
  onCardDragOver?: (e: React.DragEvent) => void;
  onCardDrop?: (e: React.DragEvent) => void;
  isCardDragOver?: boolean;
  mismatches?: any[];
  isCompactView?: boolean;
  onSaveAsTemplate?: (boqItem: BOMItem, live?: TemplateLiveState) => void;
  editedFields: Record<string, any>;
  comments: BOMComment[];
  users: User[];
  currentUser: any;
  onAddComment: (versionId: string, itemId?: string) => void;
  selectedVersionId: string | null;
  totalProducts?: number;
  onProductOrdinalChange?: (toIdx: number) => void;
  itemCategoryFilter: string;
  bomButtonsEnabled?: boolean;
  onAnalysis: (productName: string) => void;
  /** Optional: opens Product Focus Mode for this product. When omitted, no focus icon is rendered. */
  onFocusProduct?: (boqItemId: string) => void;
  allProductNames?: string[];
  onBomShopRateChangeSubmitted?: () => void;
  bomShopRateRequests?: any[];
  manualItemRequests?: any[];
  onManualItemRequestSubmitted?: () => void;
  /** Optional: re-fetch the comments list after a reason comment is saved (used by the Indicate reason flow). */
  refreshComments?: () => void | Promise<void>;
}) {
  const { toast } = useToast();
  const tableData = parseTableData(boqItem.table_data);
  const [localTarget, setLocalTarget] = useState(tableData.targetRequiredQty || 0);
  // ── Indicate reason flow (product-level) ────────────────────────────────
  // Same idea as the per-row Indicate: ticking it opens a dialog asking why;
  // the reason is saved as a comment on this product (visible later via the
  // existing Comments icon/thread), and only then is indicate actually set
  // and persisted.
  const [showIndicateReasonDialog, setShowIndicateReasonDialog] = useState(false);
  const handleConfirmIndicateReason = async (reason: string) => {
    updateEditedField(boqItem.id, "indicate", true);
    try {
      const updatedTd = { ...tableData, indicate: true };
      const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) });
      if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
    } catch (err) { console.error("Failed to save indicate", err); }
    try {
      await apiFetch("/api/boq-comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version_id: selectedVersionId,
          product_id: boqItem.id,
          comment_text: `Indicated — Reason: ${reason}`,
        }),
      });
      await refreshComments?.();
    } catch (err) {
      console.error("Failed to save indicate reason", err);
      toast({ title: "Note", description: "Marked as Indicate, but saving the reason failed.", variant: "destructive" });
    }
  };
  const [showDescTooltip, setShowDescTooltip] = useState(false);
  const [showDescriptionField, setShowDescriptionField] = useState(!!tableData?.finalize_description);
  const [tooltipPos, setTooltipPos] = useState({ x: 0, y: 0 });
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [amendRatesActive, setAmendRatesActive] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  // ── Dimensions popup (new, additive feature) ──────────────────────────
  // Shows the L x W x H saved for this item in Sketch a Plan, fetched
  // on-demand when the ruler icon next to the Notes icon is clicked.
  const [showDimensions, setShowDimensions] = useState(false);
  const [dimensionsLoading, setDimensionsLoading] = useState(false);
  const [dimensionsData, setDimensionsData] = useState<{
    found: boolean;
    length?: number | null;
    width?: number | null;
    height?: number | null;
    dimension_unit?: string | null;
    dimensions?: any;
    unit?: string | null;
    item_name?: string | null;
  } | null>(null);
  const [dimensionsError, setDimensionsError] = useState<string | null>(null);

  const handleOpenDimensions = async () => {
    setShowDimensions(true);
    setDimensionsError(null);
    setDimensionsLoading(true);
    try {
      const resp = await apiFetch(`/api/boq-items/${boqItem.id}/dimensions`);
      if (resp.ok) {
        const data = await resp.json();
        setDimensionsData(data);
      } else {
        setDimensionsError("Failed to load dimensions.");
      }
    } catch (err) {
      console.error("Failed to fetch dimensions", err);
      setDimensionsError("Failed to load dimensions.");
    } finally {
      setDimensionsLoading(false);
    }
  };
  // Step11 items marked for removal via the Trash icon, but NOT yet
  // deleted on the server. They're hidden from the BOM table below
  // (see renderLines) and shown to the Save wizard as "Marked for
  // removal" via preDeletedIndexes. The real deletion only happens when
  // the user submits the Save wizard (handleSubmitSaveEdit), which flags
  // the item with manualApproval: { status: "pending", action: "delete" }
  // on the server WITHOUT removing it from step11_items — so no other
  // item's _s11Idx ever shifts while a deletion is pending. ─────────────
  const [deletedFromBom, setDeletedFromBom] = useState<any[]>([]);
  // Engine-based material line items (tableData.materialLines) marked for
  // removal via the Trash icon, but NOT yet deleted on the server — mirrors
  // deletedFromBom above but for the product's pre-existing/original
  // materials (identified by _materialIdx instead of _s11Idx). These also
  // route through the Save wizard's approval flow now, instead of being
  // deleted instantly, so a deletion of an existing material requires the
  // same admin approval as any other change.
  const [deletedMaterialLines, setDeletedMaterialLines] = useState<any[]>([]);

  const handleCardDeleteRow = (id: string, td: any, idx: number, item?: any) => {
    // Trash icon = instant, temporary delete: it removes the row from
    // table_data and persists that right away (survives refresh), same as
    // any other BOM edit. It does NOT go through the Save wizard/admin
    // approval flow — that flow is reserved for adding new manual items
    // or editing rates/qty. Users can always re-add a material afterwards
    // if they deleted it by mistake.
    handleDeleteRow(id, td, idx, item);
  };
  const [localRemarks, setLocalRemarks] = useState(tableData.remarks || "");

  // ── Save / Save As (new manual items → existing product, additive) ─────
  const [showSaveConfirm, setShowSaveConfirm] = useState(false);
  const [showSaveEditWizard, setShowSaveEditWizard] = useState(false);
  const [showSaveUpdatePrompt, setShowSaveUpdatePrompt] = useState(false);
  const [showSaveAsWizard, setShowSaveAsWizard] = useState(false);
  const [isSubmittingSave, setIsSubmittingSave] = useState(false);

  const performDelete = async (action: "archive" | "trash", reason?: string) => {
    try {
      const url = reason
        ? `/api/boq-items/${boqItem.id}?reason=${encodeURIComponent(reason)}`
        : `/api/boq-items/${boqItem.id}`;

      const res = await apiFetch(url, { method: "DELETE" });
      if (res.ok) {
        setBoqItems(prev => prev.filter(i => i.id !== boqItem.id));
        toast({ title: "Product Deleted", description: "The product has been deleted permanently." });
        loadBoqItemsAndEdits();
      }
    } catch (err) {
      console.error("Failed to delete product", err);
    }
  };

  // ── Save: bundle all newly added manual items into one approval request,
  // adding them to THIS existing product once admin-approved. ─────────────
  const handleConfirmSave = async () => {
    if (isSubmittingSave || pendingManualItems.length === 0) return;
    setIsSubmittingSave(true);
    try {
      const res = await apiFetch("/api/boq-manual-item-requests", {
        method: "POST",
        body: JSON.stringify({
          type: "save",
          boqItemId: boqItem.id,
          itemIndexes: pendingManualItems.map((it) => it.index),
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      if (data?.table_data) {
        setBoqItems((prev) => prev.map((i) => (i.id === boqItem.id ? { ...i, table_data: data.table_data } : i)));
      }
      toast({ title: "Submitted for Approval", description: `${pendingManualItems.length} new item(s) submitted to add to ${productName}.` });
      setShowSaveConfirm(false);
    } catch (err) {
      console.error("Failed to submit Save request", err);
      toast({ title: "Error", description: "Failed to submit items for approval.", variant: "destructive" });
    } finally {
      setIsSubmittingSave(false);
    }
  };

  // ── Save (full edit): bundle added / edited / deleted materials on THIS
  // existing product into one approval request. Unlike handleConfirmSave
  // above (additive-only), this lets the user also edit or remove existing
  // materials — nothing changes on the live product until an admin
  // approves the request. ──────────────────────────────────────────────
  const handleSubmitSaveEdit = async (payload: { addedIndexes: number[]; deletedIndexes: number[]; editedItems: { index: number; patch: any }[]; deletedMaterialIndexes?: number[]; editedMaterialIndexes?: { index: number; patch: any }[]; productConfig?: any }) => {
    if (isSubmittingSave) return;
    const { addedIndexes, deletedIndexes, editedItems, deletedMaterialIndexes = [], editedMaterialIndexes = [], productConfig } = payload;
    const totalChanges = addedIndexes.length + deletedIndexes.length + editedItems.length + deletedMaterialIndexes.length + editedMaterialIndexes.length;
    if (totalChanges === 0) {
      toast({ title: "No changes", description: "Nothing was added, edited, or deleted." });
      return;
    }
    setIsSubmittingSave(true);
    try {
      const res = await apiFetch("/api/boq-manual-item-requests", {
        method: "POST",
        body: JSON.stringify({
          type: "save",
          fullEdit: true,
          boqItemId: boqItem.id,
          addedIndexes,
          deletedIndexes,
          editedItems,
          deletedMaterialIndexes,
          editedMaterialIndexes,
          productConfig,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      if (data?.table_data) {
        setBoqItems((prev) => prev.map((i) => (i.id === boqItem.id ? { ...i, table_data: data.table_data } : i)));
      }
      // The server now carries manualApproval pending-delete flags on the
      // touched step11_items and materialLines, so renderLines' filter will
      // keep hiding them from that going forward. Clear the local tracking
      // so it doesn't keep hiding anything the wizard's own "undo delete"
      // toggle un-marked before submit.
      setDeletedFromBom([]);
      setDeletedMaterialLines([]);
      toast({ title: "Submitted for Approval", description: `${totalChanges} change(s) submitted for ${productName}.` });
      setShowSaveEditWizard(false);
    } catch (err) {
      console.error("Failed to submit Save request", err);
      toast({ title: "Error", description: "Failed to submit changes for approval.", variant: "destructive" });
    } finally {
      setIsSubmittingSave(false);
    }
  };

  // ── Save As: bundle selected manual items + calc config into one request
  // that creates a brand-new Product Card once admin-approved. ────────────
  const handleSubmitSaveAs = async (payload: { newProductName: string; selectedIndexes: number[]; items: any[]; calculatedResults: any; productConfig?: any }) => {
    if (isSubmittingSave) return;
    setIsSubmittingSave(true);
    try {
      const res = await apiFetch("/api/boq-manual-item-requests", {
        method: "POST",
        body: JSON.stringify({
          type: "save_as",
          boqItemId: boqItem.id,
          itemIndexes: payload.selectedIndexes,
          newProductName: payload.newProductName,
          items: payload.items,
          calculatedResults: payload.calculatedResults,
          productConfig: payload.productConfig,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      if (data?.table_data) {
        setBoqItems((prev) => prev.map((i) => (i.id === boqItem.id ? { ...i, table_data: data.table_data } : i)));
      }
      toast({ title: "Submitted for Approval", description: `"${payload.newProductName}" submitted for admin approval as a new product.` });
      setShowSaveAsWizard(false);
      onManualItemRequestSubmitted?.();
    } catch (err) {
      console.error("Failed to submit Save As request", err);
      toast({ title: "Error", description: "Failed to submit new product for approval.", variant: "destructive" });
    } finally {
      setIsSubmittingSave(false);
    }
  };

  useEffect(() => {
    setLocalTarget(tableData.targetRequiredQty || 0);
    setLocalRemarks(tableData.remarks || "");
  }, [tableData.targetRequiredQty, tableData.remarks]);

  const step11Items = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
  const productName = tableData.product_name || boqItem.estimator;

  // Rename, offered only on products imported from a vendor quote.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const saveName = async () => {
    const name = (nameDraft || "").trim();
    setNameDraft(null);
    if (!name || name === productName) return;
    try {
      const updatedTd = { ...tableData, product_name: name };
      const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd, changed_fields: { product_name: name } }) });
      if (!resp.ok) throw new Error();
      setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i));
    } catch {
      toast({ title: "Error", description: "Failed to rename product", variant: "destructive" });
    }
  };
  const productClass = useProductClassification(tableData);

  // ── Save / Save As eligibility ──────────────────────────────────────────
  // Newly added manual items (via the existing "+ Add Item" button) that
  // have not yet been locked into a pending Save / Save As approval
  // request. Purely additive: reads the same step11_items array Add Item
  // already writes to.
  const pendingManualItems: PendingManualItem[] = step11Items
    .map((it: any, index: number) => ({ ...it, index }))
    .filter((it: any) => it.manual === true && !it.manualApproval);
  const awaitingApprovalItems = step11Items
    .map((it: any, index: number) => ({ ...it, index }))
    .filter((it: any) => it.manual === true && it.manualApproval?.status === "pending");
  const materialLinesArr: any[] = Array.isArray(tableData.materialLines) ? tableData.materialLines : [];
  const awaitingApprovalMaterialLines = materialLinesArr.filter((l: any) => l?.manualApproval?.status === "pending");
  // ── Save As status indicator ────────────────────────────────────────────
  // Save As creates a brand-new product that doesn't exist as a card until
  // approved, so there's nowhere else to surface its outcome. We show it
  // here, on the originating card, using the most recent request submitted
  // from it (pending / approved / rejected).
  const latestSaveAsRequest = (manualItemRequests || [])
    .filter((r: any) => r.type === "save_as" && r.boq_item_id === boqItem.id)
    .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];
  const existingProductNamesInVersion = Array.isArray(allProductNames) && allProductNames.length > 0
    ? allProductNames
    : [productName];
  const isBifProd = (productName || "").toLowerCase().includes('bif');
  const isLumpSum = getEditedValue(boqItem.id, "is_lump_sum", tableData.is_lump_sum || false);
  const isExpanded = expandedProductIds.has(boqItem.id);
  const isProductIndicate = getEditedValue(boqItem.id, "indicate", tableData.indicate || false);
  const toggle = () => setExpandedProductIds((prev: Set<string>) => { const n = new Set(prev); n.has(boqItem.id) ? n.delete(boqItem.id) : n.add(boqItem.id); return n; });

  // Drag state for row reorder
  const dragIdxRef = useRef<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // local ordered items state for drag reorder (non-engine)
  const [localItems, setLocalItems] = useState<any[]>([]);
  const [reorderInit, setReorderInit] = useState(false);

  const calculationTarget = (localTarget === undefined || localTarget === null || localTarget === "" || isNaN(Number(localTarget))) ? 1 : Math.max(0, Number(localTarget));


  let displayLines: any[] = step11Items;
  let isEngineBased = false;
  const isLooseItem = !tableData.materialLines || tableData.targetRequiredQty === undefined || tableData.targetRequiredQty === null;
  const isMultiItemLooseProduct = isLooseItem && step11Items.length > 1 && !tableData.vendor_quote_id; // Save As is optional for imported quotes

  if (tableData.materialLines && tableData.targetRequiredQty !== undefined) {
    isEngineBased = true;
    const boqResult = computeBoq(
      tableData.configBasis || { requiredUnitType: "Sqft", baseRequiredQty: 1, wastagePctDefault: 0 },
      tableData.materialLines || [],
      calculationTarget
    );
    const computedLines = boqResult.computed.map((line: any, idx: number) => {
      const itemKey = `${boqItem.id}-engine-${idx}`;
      const isFrozen = line.freezeAndEdit || line.freeze_and_edit;
      const qty = Number(getEditedValue(itemKey, "qty", line.perUnitQty));
      const sRate = Number(getEditedValue(itemKey, "supply_rate", line.supplyRate));
      const iRate = Number(getEditedValue(itemKey, "install_rate", line.installRate));
      const rate = Number(getEditedValue(itemKey, "rate", sRate + iRate)) || (sRate + iRate);
      // Original engine rate (before any user edits) — used for rate amendment comparison
      const originalEngineRate = Number(line.supplyRate || 0) + Number(line.installRate || 0);

      const isLumpSumLine = (line.unit || "").toLowerCase() === "ls";
      const reqQty = calculationTarget === 0 ? 0 : (isFrozen ? line.roundOffQty : (isLumpSumLine ? 1 : Number((qty * calculationTarget).toFixed(2))));
      const roundOff = calculationTarget === 0 ? 0 : (isFrozen ? line.roundOffQty : (isLumpSumLine ? 1 : (line.applyRounding !== false ? ceilQty(reqQty) : reqQty)));

      return {
        title: line.name, description: getEditedValue(itemKey, "description", line.description || line.name), unit: line.unit, shop_name: line.shop_name,
        qtyPerSqf: isLumpSumLine ? 1 : qty, requiredQty: reqQty, roundOff: roundOff,
        rateSqft: rate, amount: Number((roundOff * rate).toFixed(2)), s_no: idx + 1, manual: false,
        // Include individual rates so SaveAs wizard can read them correctly
        supply_rate: sRate, install_rate: iRate,
        // Include wastagePct from the original materialLine so SaveAs wizard preserves it
        wastagePct: line.wastagePct,
        // Raw saved Step 3 values (qty at the product's basis, item description) so
        // the Save screen can show exactly what Manage Product Step 3 shows.
        _baseQtyAtBasis: line.baseQty,
        _location: line.location,
        _materialIdx: idx, itemKey,
        freezeAndEdit: line.freezeAndEdit,
        freeze_and_edit: line.freeze_and_edit,
        category: line.category,
        is_project_pricing: line.is_project_pricing,
        indicate: getEditedValue(itemKey, "indicate", line.indicate || false),
        // Rate amendment fields
        original_engine_rate: originalEngineRate,
        original_rate: getEditedValue(itemKey, "original_rate", line.original_rate),
        rate_amendment_status: getEditedValue(itemKey, "rate_amendment_status", line.rate_amendment_status),
        po_use_amended_rate: getEditedValue(itemKey, "po_use_amended_rate", line.po_use_amended_rate === true),
        id: line.id || line.materialId,
        materialId: line.materialId || line.id,
        // Carry through the pending-approval flag (if any) set on the raw
        // materialLine by the server, so the removal filter below can hide
        // it the same way pending-delete step11_items are hidden.
        manualApproval: line.manualApproval
      };
    });
    const manualStep11 = step11Items.map((it: any, s11Idx: number) => {
      if (!it?.manual) return null;
      // Also skip if this item is somehow already represented in materialLines (by ID comparison)
      // This handles cases where a template might have both populated inconsistently
      if (tableData.materialLines?.some((ml: any) => (ml.id || ml.materialId) === it.id)) return null;

      const itemKey = it.itemKey || `${boqItem.id}-manual-${s11Idx}`;
      const qty = Number(getEditedValue(itemKey, "qty", it.qtyPerSqf ?? it.qty ?? 0)) || 0;
      const sRate = Number(getEditedValue(itemKey, "supply_rate", it.supply_rate ?? 0)) || 0;
      const iRate = Number(getEditedValue(itemKey, "install_rate", it.install_rate ?? 0)) || 0;
      const rate = Number(getEditedValue(itemKey, "rate", sRate + iRate)) || (sRate + iRate);

      // --- FIX: Manual items should NOT be scaled by calculationTarget ---
      const isLumpSumLine = (it.unit || "").toLowerCase() === "ls";
      const reqQty = calculationTarget === 0 ? 0 : (isLumpSumLine ? 1 : qty);
      const roundOff = reqQty; // No rounding for manual items usually, or just keep as is
      const amount = Number((reqQty * rate).toFixed(2));
      const originalEngineRate = Number(it.supply_rate || 0) + Number(it.install_rate || 0);
      return {
        ...it,
        manual: true,
        itemKey,
        _s11Idx: s11Idx,
        qtyPerSqf: isLumpSumLine ? 1 : qty,
        requiredQty: reqQty,
        roundOff,
        amount,
        supply_rate: sRate,
        install_rate: iRate,
        indicate: getEditedValue(itemKey, "indicate", it.indicate || false),
        original_engine_rate: originalEngineRate,
        original_rate: getEditedValue(itemKey, "original_rate", it.original_rate),
        rate_amendment_status: getEditedValue(itemKey, "rate_amendment_status", it.rate_amendment_status),
        po_use_amended_rate: getEditedValue(itemKey, "po_use_amended_rate", it.po_use_amended_rate === true),
        id: it.id || it.materialId,
        materialId: it.materialId || it.id
      };
    }).filter(Boolean);
    displayLines = [...computedLines, ...manualStep11];
  } else {
    displayLines = step11Items.map((it: any, s11Idx: number) => {
      const itemKey = it.itemKey || `${boqItem.id}-manual-${s11Idx}`;
      const baseQty = Number(getEditedValue(itemKey, "qty", it.qtyPerSqf ?? it.qty ?? 0)) || 0;
      const sRate = Number(getEditedValue(itemKey, "supply_rate", it.supply_rate ?? 0)) || 0;
      const iRate = Number(getEditedValue(itemKey, "install_rate", it.install_rate ?? 0)) || 0;
      const rate = Number(getEditedValue(itemKey, "rate", sRate + iRate)) || (sRate + iRate);

      // --- FIX: For non-engine products/manual items, don't scale by default if it's a fixed item ---
      // However, some "Product Templates" might still want scaling. 
      // But based on user feedback, manual additions should not scale.
      const isManual = it.manual || !tableData.materialLines;
      const isLumpSumLine = (it.unit || "").toLowerCase() === "ls";
      const scaledQty = isManual ? (isLumpSumLine ? 1 : baseQty) : (calculationTarget === 0 ? 0 : (isLumpSumLine ? 1 : Number((baseQty * calculationTarget).toFixed(2))));
      const roundOff = isManual ? scaledQty : (calculationTarget === 0 ? 0 : ((it.applyRounding !== false && !isLumpSumLine) ? ceilQty(scaledQty) : scaledQty));
      const amount = Number((roundOff * rate).toFixed(2));
      const originalEngineRate = Number(it.supply_rate || 0) + Number(it.install_rate || 0);
      return {
        ...it,
        itemKey,
        _s11Idx: s11Idx,
        qtyPerSqf: isLumpSumLine ? 1 : baseQty,
        qty: scaledQty,
        roundOff,
        rateSqft: rate,
        amount,
        manual: isManual,
        indicate: getEditedValue(itemKey, "indicate", it.indicate || false),
        original_engine_rate: originalEngineRate,
        original_rate: getEditedValue(itemKey, "original_rate", it.original_rate),
        rate_amendment_status: getEditedValue(itemKey, "rate_amendment_status", it.rate_amendment_status),
        po_use_amended_rate: getEditedValue(itemKey, "po_use_amended_rate", it.po_use_amended_rate === true),
        id: it.id || it.materialId,
        materialId: it.materialId || it.id
      };
    });
  }

  // Sync localItems immediately during render if dependencies change (avoids visual lag)
  const syncRef = useRef({
    step11Length: -1,
    materialLength: -1,
    tableData: null as any,
    calculationTarget: -1,
    editedFields: null as any
  });

  let shouldSync = false;
  if (
    syncRef.current.step11Length !== step11Items.length ||
    syncRef.current.materialLength !== tableData.materialLines?.length ||
    syncRef.current.tableData !== boqItem.table_data ||
    syncRef.current.calculationTarget !== calculationTarget ||
    syncRef.current.editedFields !== editedFields
  ) {
    shouldSync = true;
    syncRef.current = {
      step11Length: step11Items.length,
      materialLength: tableData.materialLines?.length,
      tableData: boqItem.table_data,
      calculationTarget,
      editedFields
    };
  }

  if (shouldSync) {
    setLocalItems(displayLines);
    if (!reorderInit) setReorderInit(true);
  }

  // Use updated displayLines directly if we just synced, otherwise use localItems
  const rawRenderLines = shouldSync ? displayLines : (reorderInit ? localItems : displayLines);

  // Hide items marked for removal — either locally (trash icon clicked,
  // not yet submitted) or already flagged pending-delete on the server
  // (Save wizard submitted, awaiting admin approval). The underlying
  // step11_items array is untouched in both cases, so this is purely a
  // display filter. Also used below to exclude their amounts from totals.
  const deletedS11Indexes = useMemo(
    () => new Set(deletedFromBom.map((i: any) => i._s11Idx)),
    [deletedFromBom]
  );
  const deletedMaterialLineIndexes = useMemo(
    () => new Set(deletedMaterialLines.map((i: any) => i._materialIdx)),
    [deletedMaterialLines]
  );
  const isMarkedForRemoval = (it: any) =>
    (it._s11Idx !== undefined && deletedS11Indexes.has(it._s11Idx)) ||
    (it._materialIdx !== undefined && deletedMaterialLineIndexes.has(it._materialIdx)) ||
    (it.manualApproval?.status === "pending" && it.manualApproval?.action === "delete");
  const renderLines = rawRenderLines.filter((it: any) => !isMarkedForRemoval(it));

  // ── Items shown inside the Save wizard: visible rows + anything marked
  // for removal locally (so the wizard can show it struck-through with the
  // toggle pre-checked). Step11 items keep their real _s11Idx as `index`;
  // everything else (engine/materialLine rows) gets a unique negative
  // sentinel index to avoid colliding with real step11 positions — the
  // wizard still reads the real position off `_materialIdx` when building
  // the submit payload.
  //
  // IMPORTANT: the sentinel must be derived from the material's own stable
  // `_materialIdx` (its fixed position in tableData.materialLines), NOT from
  // this item's position in the combined [...renderLines, ...deletedFromBom,
  // ...deletedMaterialLines] array. That array's length/order shifts every
  // time an item is added or removed elsewhere on the card (e.g. adding a
  // new manual item, or restoring/deleting another material), which was
  // causing a deleted material's sentinel index to change between renders —
  // losing the match in wizardPreDeletedIndexes below and in the wizard's
  // own deletedIndexes state, so the deletion silently stopped showing as
  // "marked for removal" once anything else on the card changed. Keying off
  // `_materialIdx` keeps a given material's sentinel identical no matter
  // what else is added or deleted around it. ─────────────────────────────
  const wizardItems = [...renderLines, ...deletedFromBom, ...deletedMaterialLines].map((it: any, index: number) => ({
    ...it,
    index: it._s11Idx !== undefined ? it._s11Idx : -1_000_000 - (it._materialIdx !== undefined ? it._materialIdx : index),
  })) as PendingManualItem[];
  const wizardPreDeletedIndexes = wizardItems
    .filter((it: any) => deletedFromBom.some((i: any) => i._s11Idx === it._s11Idx) || deletedMaterialLines.some((i: any) => i._materialIdx === it._materialIdx))
    .map((it: any) => it.index);

  const handleRowReorder = async (newOrder: any[]) => {
    setLocalItems(newOrder);

    // Prepare updated data structures for persistence
    let updatedTd = { ...tableData };

    if (isEngineBased) {
      // Reorder materialLines for engine products
      const newMaterialLines = newOrder
        .filter(item => item._materialIdx !== undefined)
        .map(item => tableData.materialLines[item._materialIdx]);

      // Reorder step11_items for manual products within engine project
      const newStep11 = newOrder
        .filter(item => item._s11Idx !== undefined)
        .map(item => step11Items[item._s11Idx]);

      updatedTd = { ...updatedTd, materialLines: newMaterialLines, step11_items: newStep11 };
    } else {
      // Reorder step11_items for non-engine products
      const newStep11 = newOrder.map(item => {
        const origIdx = item._s11Idx;
        return origIdx !== undefined ? step11Items[origIdx] : item;
      });
      updatedTd = { ...updatedTd, step11_items: newStep11 };
    }

    try {
      const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ table_data: updatedTd }),
      });
      if (resp.ok) {
        setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i));
      }
    } catch (err) {
      console.error("Failed to save row order", err);
    }
  };


  const totalAmount = displayLines
    .filter((it: any) => !isMarkedForRemoval(it))
    .reduce((sum: number, it: any) => sum + (Number(it.amount) || 0), 0);

  // Calculate Standard Rate at Base Qty (e.g. 100 Sqft) to ensure consistency across projects
  const baseQty = Number(tableData.configBasis?.baseRequiredQty || 1);
  let standardRate = 0;
  if (isEngineBased) {
    // Priority 1: Use the total_cost saved in tableData/configBasis (from Manage Product)
    const savedTotalCost = Number(tableData.total_cost ?? tableData.configBasis?.total_cost ?? 0);
    if (savedTotalCost > 0) {
      standardRate = savedTotalCost / baseQty;
    } else {
      // Priority 2: Fallback to dynamic calculation if no saved cost exists
      try {
        const resBase = computeBoq(
          { ...(tableData.configBasis || { requiredUnitType: "Sqft", baseRequiredQty: 1, wastagePctDefault: 0 }), wastagePctDefault: 0 },
          (tableData.materialLines || []).map((l: any) => ({ ...l, applyWastage: false })),
          baseQty
        );
        standardRate = resBase.grandTotal / baseQty;
      } catch { }
    }
  }

  // Use normalized standard rate if enabled
  const useStandardRate = !!tableData.use_standard_rate;
  const ratePerUnit = useStandardRate ? standardRate : (calculationTarget > 0 ? totalAmount / calculationTarget : (isEngineBased ? 0 : totalAmount));

  // Final grand total reflects the standard rate if used
  const grandTotalValue = useStandardRate ? (standardRate * calculationTarget) : totalAmount;
  const displayQty = isLumpSum ? 1 : calculationTarget;
  const displayRate = isLumpSum ? grandTotalValue : ratePerUnit;

  const roundOffAdjustment = grandTotalValue - totalAmount;

  const images = parseImages(tableData.image);
  const displayImage = images.length > 0 ? images[0] : null;

  // Whether ANY individual item/row inside this product is marked as "Indicate".
  // Purely a visual cue: when the card is collapsed you can't see the red row
  // inside, so we also tint the card border/header if a child row is indicated,
  // even if the whole-product "Indicate" checkbox itself is unchecked. This does
  // NOT change what "indicate" means for the product record — isProductIndicate
  // (and its checkbox below) still reflects only the actual product-level value.
  const hasIndicatedItem = displayLines.some((it: any) => !!it.indicate);
  const showIndicateStyling = isProductIndicate || hasIndicatedItem;

  return (
    <div
      className={`border rounded-lg overflow-hidden transition-all ${isCardDragOver ? 'ring-2 ring-blue-400 bg-blue-50/30' : ''} ${showIndicateStyling ? 'border-rose-300 ring-1 ring-rose-200' : ''}`}
      draggable={!isVersionSubmitted}
      onDragStart={onCardDragStart}
      onDragOver={onCardDragOver}
      onDrop={onCardDrop}
    >
      {/* Header Row */}
      <div className={`${showIndicateStyling ? 'bg-rose-100/50 border-rose-200' : 'bg-gray-100 border-gray-200'} px-4 py-2 flex flex-wrap justify-between items-center border-b gap-x-4 gap-y-2`}>
        <div className="flex items-center gap-3 font-bold text-gray-800 flex-1 min-w-0">
          <GripVertical className={`h-4 w-4 flex-shrink-0 ${isVersionSubmitted ? 'text-gray-200' : 'text-gray-400 hover:text-blue-500 cursor-grab'}`} />
          {!isVersionSubmitted && (
            <select
              value={boqIdx}
              onChange={(e) => onProductOrdinalChange?.(parseInt(e.target.value))}
              onClick={(e) => e.stopPropagation()}
              className={`text-xs p-0.5 border border-slate-200 rounded outline-none cursor-pointer text-slate-700 ${showIndicateStyling ? 'bg-rose-50 border-rose-200' : 'bg-white'}`}
            >
              {Array.from({ length: totalProducts || 1 }).map((_, i) => (
                <option key={i} value={i}>{i + 1}</option>
              ))}
            </select>
          )}
          {displayImage && <img src={displayImage} alt={productName} className="h-7 w-7 object-cover rounded shadow-sm border border-slate-200" />}
          {nameDraft !== null ? (
            <input
              autoFocus
              className="h-7 w-64 rounded border border-slate-300 px-2 text-sm font-normal text-slate-800"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") setNameDraft(null);
              }}
              onBlur={saveName}
            />
          ) : (
            <span className="truncate max-w-[200px] sm:max-w-sm text-sm" title={productName}>
              {isVersionSubmitted ? `${boqIdx + 1}. ` : ""}{productName}
            </span>
          )}
          {tableData.vendor_quote_id && !isVersionSubmitted && nameDraft === null && (
            <button type="button" title="Rename product" className="p-1 text-slate-400 hover:text-indigo-600"
              onClick={(e) => { e.stopPropagation(); setNameDraft(productName); }}>
              <Edit className="h-3.5 w-3.5" />
            </button>
          )}

          {!isCompactView && !isVersionSubmitted && (
            <div className="flex items-center gap-2 ml-2">
              <label className="flex items-center gap-1 text-[10px] text-blue-600 font-bold bg-white px-1.5 py-0.5 rounded border border-blue-200 shadow-sm cursor-pointer whitespace-nowrap" onClick={e => e.stopPropagation()}>
                <input type="checkbox" checked={isLumpSum} onChange={async (e) => {
                  const checked = e.target.checked;
                  updateEditedField(boqItem.id, "is_lump_sum", checked);
                  try {
                    let updatedTd = { ...tableData, is_lump_sum: checked };
                    const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) });
                    if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                  } catch (err) { console.error("Failed to save is_lump_sum", err); }
                }} />
                Convert to LS
              </label>
              <label className="flex items-center gap-1 text-[10px] text-blue-700 font-bold bg-white px-1.5 py-0.5 rounded border border-blue-300 shadow-sm cursor-pointer whitespace-nowrap" onClick={e => e.stopPropagation()}>
                <input type="checkbox" checked={useStandardRate} onChange={async (e) => {
                  const checked = e.target.checked;
                  try {
                    const updatedTd = { ...tableData, use_standard_rate: checked };
                    const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) });
                    if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                  } catch (err) { console.error("Failed to toggle standard rate", err); }
                }} />
                Fixed Rate
              </label>
              <label className="flex items-center gap-1 text-[10px] text-rose-600 font-bold bg-white px-1.5 py-0.5 rounded border border-rose-200 shadow-sm cursor-pointer whitespace-nowrap" onClick={e => e.stopPropagation()}>
                <input type="checkbox" checked={isProductIndicate} onChange={async (e) => {
                  const checked = e.target.checked;
                  if (checked) {
                    setShowIndicateReasonDialog(true);
                    return;
                  }
                  updateEditedField(boqItem.id, "indicate", checked);
                  try {
                    const updatedTd = { ...tableData, indicate: checked };
                    const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) });
                    if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                  } catch (err) { console.error("Failed to save indicate", err); }
                }} />
                Indicate
              </label>
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {isCompactView && (
            <div className="flex items-center gap-3 text-[11px] bg-white px-2 py-0.5 rounded border border-slate-200 shadow-sm whitespace-nowrap">
              <span className="font-semibold text-slate-500">Rate: <span className="text-blue-700 font-bold">₹{displayRate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></span>
              <div className="w-px h-3 bg-slate-300"></div>
              <span className="font-semibold text-slate-500">Total: <span className="text-slate-900 font-bold">₹{grandTotalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></span>

            </div>
          )}
          {tableData.is_finalized && <span className="bg-green-100 text-green-700 px-2 py-0.5 rounded font-bold text-[10px]">Finalized</span>}
          <Button variant="ghost" size="sm" className={`h-7 w-7 p-0 ${showNotes ? 'bg-amber-100 text-amber-700' : 'text-slate-400 hover:text-amber-600'}`} title="Sketch Notes" onClick={(e) => { e.stopPropagation(); setShowNotes(!showNotes); }}>
            <FileText className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-slate-400 hover:text-indigo-600" title="Dimensions" onClick={(e) => { e.stopPropagation(); handleOpenDimensions(); }}>
            <Ruler className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="sm" className="h-7 w-7 p-0" title={isExpanded ? "Collapse" : "Expand"} onClick={toggle}>
            {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </Button>
          {onFocusProduct && (
            <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-slate-400 hover:text-blue-600" title="Focus on this product" onClick={(e) => { e.stopPropagation(); onFocusProduct(boqItem.id); }}>
              <Maximize2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {/* Sketch Notes Section */}
      {showNotes && (
        <div className="bg-amber-50/50 border-b border-amber-100 p-3 flex flex-col gap-2 shadow-inner">
          <div className="text-[11px] font-bold text-amber-800 flex items-center gap-1 uppercase tracking-wide">
            <FileText className="w-3 h-3" /> Sketch Notes
          </div>
          <textarea
            className="text-sm bg-white border border-amber-200 rounded-md p-2.5 focus:outline-none focus:ring-2 focus:ring-amber-400 w-full min-h-[60px] text-slate-700 placeholder:text-amber-900/30 shadow-sm transition-all"
            placeholder="Enter notes or instructions for this item. This will sync to Sketch a Plan."
            value={localRemarks}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setLocalRemarks(e.target.value)}
            onBlur={async () => {
              if (localRemarks === (tableData.remarks || "")) return;
              updateEditedField(boqItem.id, "remarks", localRemarks);
              try {
                const updatedTd = { ...tableData, remarks: localRemarks };
                const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd, changed_fields: { remarks: localRemarks } }) });
                if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
              } catch (err) { console.error("Failed to save sketch notes", err); }
            }}
          />
        </div>
      )}

      {/* Dimensions Popup (new, additive feature) */}
      <Dialog open={showDimensions} onOpenChange={setShowDimensions}>
        <DialogContent className="sm:max-w-[520px]" onClick={(e) => e.stopPropagation()}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Ruler className="h-4 w-4 text-indigo-600" /> Dimensions
            </DialogTitle>
            <DialogDescription>
              Saved for this item in Sketch a Plan.
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            {dimensionsLoading ? (
              <div className="flex items-center gap-2 text-sm text-slate-500 justify-center py-6">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading...
              </div>
            ) : dimensionsError ? (
              <div className="text-sm text-rose-600 text-center py-4">{dimensionsError}</div>
            ) : dimensionsData?.found ? (
              (() => {
                // Sketch items can carry multiple sub-dimensions (e.g. "Wall A",
                // "Wall B" under one product). Show each one; fall back to the
                // single length/width/height when there's no sub-dimensions array.
                const subDims: any[] = Array.isArray(dimensionsData.dimensions) && dimensionsData.dimensions.length > 0
                  ? dimensionsData.dimensions
                  : [{ length: dimensionsData.length, width: dimensionsData.width, height: dimensionsData.height, note: null }];
                const unit = dimensionsData.dimension_unit || "ft";
                const hasAny = subDims.some(d => d.length !== null && d.length !== undefined || d.width !== null && d.width !== undefined || d.height !== null && d.height !== undefined);

                if (!hasAny) {
                  return (
                    <div className="text-sm text-slate-500 text-center py-4">
                      No dimensions have been saved for this item in Sketch a Plan.
                    </div>
                  );
                }

                // Display-only totals: same rule as Sketch a Plan qty (product of the non-zero L/W/H).
                const rowTotal = (d: any) => {
                  const p = [d.length, d.width, d.height].map((v: any) => parseFloat(v) || 0).filter((v: number) => v !== 0);
                  return p.length ? p.reduce((acc: number, v: number) => acc * v, 1) : 0;
                };
                const fmt = (n: number) => (unit === "mm" ? Math.round(n).toString() : n.toFixed(2));
                const visible = subDims.filter((d) => [d.length, d.width, d.height].some((v) => v !== null && v !== undefined && v !== ""));
                const fullQty = unit === "ls" ? 0 : visible.reduce((sum: number, d: any) => sum + rowTotal(d), 0);
                const cols = "grid grid-cols-[120px_1fr_1fr_1fr_80px] gap-2 items-center px-3";

                return (
                  <div className="border rounded-lg overflow-hidden">
                    <div className={`${cols} py-1.5 bg-slate-50 border-b text-[10px] font-bold uppercase tracking-wider text-slate-500`}>
                      <span>Item</span>
                      <span className="text-center">Length</span>
                      <span className="text-center">Width</span>
                      <span className="text-center">Height</span>
                      <span className="text-center">Total</span>
                    </div>
                    <div className="divide-y max-h-[320px] overflow-y-auto">
                      {visible.map((d, i) => (
                        <div key={i} className={`${cols} py-2 text-sm`}>
                          <span className={`text-xs font-bold truncate ${i === 0 ? "text-slate-600" : "text-indigo-600"}`} title={d.note || (i === 0 ? "Primary" : "Sub note")}>
                            {i === 0 ? "Primary" : `Sub: ${d.note || "Untitled"}`}
                          </span>
                          <span className="text-center font-semibold text-slate-700">{d.length ?? "-"}</span>
                          <span className="text-center font-semibold text-slate-700">{d.width ?? "-"}</span>
                          <span className="text-center font-semibold text-slate-700">{d.height ?? "-"}</span>
                          <span className="text-center font-bold text-indigo-700 bg-indigo-50 rounded py-0.5">{unit === "ls" ? "-" : fmt(rowTotal(d))}</span>
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between px-3 py-2 bg-indigo-50/60 border-t">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Full Qty</span>
                      <span className="text-sm font-extrabold text-indigo-700">
                        {unit === "ls" ? "1" : fmt(fullQty)}
                        <span className="text-xs font-semibold text-slate-500 ml-1">{unit}</span>
                      </span>
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="text-sm text-slate-500 text-center py-4">
                No dimensions have been saved for this item in Sketch a Plan.
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Content Area */}
      {!isCompactView && (
        <div className="px-4 py-3 space-y-3">
          <div className="space-y-3">
            {/* Row 2: Area + Add Item + Finalize */}
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded px-2 py-1 shadow-sm">
                <MapPin className="h-3 w-3 text-slate-400 shrink-0" />
                <input
                  type="text"
                  placeholder="Area (e.g. Hall)"
                  className="text-xs w-32 h-6 border-none outline-none focus:ring-0 bg-transparent font-bold text-slate-700"
                  value={tableData.category || ""}
                  onChange={(e) => {
                    const newArea = e.target.value;
                    updateEditedField(boqItem.id, "category", newArea);
                    updateEditedField(boqItem.id, "category_name", newArea);
                  }}
                  onBlur={async () => {
                    const newArea = editedFields[boqItem.id]?.category;
                    if (newArea === undefined) return;
                    try {
                      const updatedTd = { ...tableData, category: newArea, category_name: newArea };
                      if (updatedTd.materialLines) {
                        updatedTd.materialLines = updatedTd.materialLines.map((ml: any) => ({ ...ml, category: newArea }));
                      }
                      const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd }) });
                      if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                    } catch (err) { console.error("Failed to save area", err); }
                  }}
                />
              </div>

              {productClass.subcategory && (
                <span
                  className="inline-flex items-center rounded border border-teal-100 bg-teal-50 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-tight text-teal-700"
                  title="Subcategory"
                  data-testid={`text-subcategory-${boqItem.id}`}
                >
                  {productClass.subcategory}
                </span>
              )}

              <div className="flex items-center gap-2">
                {bomShopRateRequests?.some(r => r.boq_item_id === boqItem.id && (r.approved === null || r.approved === undefined)) && (
                  <span className="text-[10px] font-bold text-amber-600 bg-amber-50 px-2 py-1 rounded border border-amber-200 flex items-center gap-1.5 uppercase tracking-wider h-7">
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                    </span>
                    Awaiting Approval
                  </span>
                )}
                {!tableData.is_finalized && (
                  <IconActionButton
                    icon={Plus}
                    label="Add Item"
                    tone="slate"
                    onClick={() => handleAddItem(boqItem.id)}
                    disabled={isVersionSubmitted || !bomButtonsEnabled}
                  />
                )}
              </div>

              <div className="w-px self-stretch bg-slate-200 mx-0.5 hidden sm:block" />
              <div className="flex items-center gap-2">
                <div className="flex flex-col bg-white border border-slate-200 rounded px-3 py-1 shadow-sm min-w-[100px]">
                  <span className="text-[9px] text-slate-400 font-black uppercase tracking-tight">Rate per {isLumpSum ? "LS" : (tableData.configBasis?.requiredUnitType || "Unit")}</span>
                  <div className="text-sm font-black text-blue-700 leading-tight">
                    ₹{displayRate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </div>
                </div>
                <div className="flex flex-col bg-white border border-slate-200 rounded px-3 py-1 shadow-sm min-w-[100px]">
                  <span className="text-[9px] text-slate-400 font-black uppercase tracking-tight">Grand Total</span>
                  <span className="text-sm font-black text-slate-900 leading-tight">₹{grandTotalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>

                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <IconActionButton
                  icon={Percent}
                  label={amendRatesActive ? "Done editing rates" : "Amend rates"}
                  tone="orange"
                  active={amendRatesActive}
                  onClick={() => setAmendRatesActive(!amendRatesActive)}
                  disabled={isVersionSubmitted || tableData.is_finalized}
                />
                <IconActionButton
                  icon={History}
                  label="Analysis"
                  tone="blue"
                  onClick={() => onAnalysis(productName)}
                />
                <IconActionButton
                  icon={FileText}
                  label="Save as template"
                  tone="slate"
                  disabled={isVersionSubmitted}
                  onClick={() => onSaveAsTemplate?.(boqItem)}
                />
                {(!isVersionSubmitted && (bomButtonsEnabled || pendingManualItems.length > 0)) && (
                  <>
                    {!isLooseItem && (
                      <IconActionButton
                        icon={Save}
                        label={pendingManualItems.length > 0 ? `Save (${pendingManualItems.length} new item${pendingManualItems.length === 1 ? "" : "s"})` : "Save changes"}
                        tone="emerald"
                        badge={pendingManualItems.length}
                        onClick={() => setShowSaveUpdatePrompt(true)}
                      />
                    )}
                    <IconActionButton
                      icon={Copy}
                      label="Save as new product"
                      tone="indigo"
                      onClick={() => setShowSaveAsWizard(true)}
                    />
                  </>
                )}
                <IconActionButton
                  icon={MessageSquare}
                  label={`Comments (${comments.filter(c => c.product_id === boqItem.id || (c.item_id && c.item_id.startsWith(boqItem.id))).length})`}
                  tone="slate"
                  badge={(() => {
                    return comments.filter(c => {
                      if (c.product_id !== boqItem.id && !(c.item_id && c.item_id.startsWith(boqItem.id))) return false;
                      if (c.user_id === currentUser?.id) return false;
                      const isVisible = (!c.visible_to || c.visible_to.length === 0 || c.visible_to.includes(currentUser?.username));
                      return isVisible && (!c.read_by || !c.read_by.includes(currentUser?.id));
                    }).length;
                  })()}
                  onClick={() => onAddComment(selectedVersionId!, boqItem.id)}
                />
                {!isBifProd && (
                  <IconActionButton
                    icon={Trash2}
                    label="Delete product"
                    tone="red"
                    disabled={isVersionSubmitted}
                    onClick={() => setDeleteConfirmOpen(true)}
                  />
                )}
                <div className="relative inline-flex">
                  <IconActionButton
                    icon={AlignLeft}
                    label={showDescriptionField ? "Hide description" : (tableData.finalize_description ? "Show description" : "Add description")}
                    tone="slate"
                    active={showDescriptionField}
                    onClick={() => setShowDescriptionField(!showDescriptionField)}
                  />
                  {!showDescriptionField && tableData.finalize_description && (
                    <span className="absolute -top-1.5 -right-1.5 h-2.5 w-2.5 rounded-full bg-blue-500 border border-white" />
                  )}
                </div>
              </div>
            </div>

            {(awaitingApprovalItems.length + awaitingApprovalMaterialLines.length) > 0 && (
              <div className="text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5 inline-flex items-center gap-1.5 w-fit">
                <Clock className="h-3 w-3" />
                {awaitingApprovalItems.length + awaitingApprovalMaterialLines.length} item{(awaitingApprovalItems.length + awaitingApprovalMaterialLines.length) === 1 ? "" : "s"} awaiting admin approval
              </div>
            )}

            {latestSaveAsRequest?.status === "pending" && (
              <span className="text-[10px] font-bold text-amber-600 bg-amber-50 px-2 py-1 rounded border border-amber-200 inline-flex items-center gap-1.5 uppercase tracking-wider w-fit">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                </span>
                "{latestSaveAsRequest.new_product_name}" Awaiting Approval
              </span>
            )}
            {latestSaveAsRequest?.status === "approved" && (
              <span className="text-[10px] font-bold text-green-700 bg-green-50 px-2 py-1 rounded border border-green-200 inline-flex items-center gap-1.5 uppercase tracking-wider w-fit">
                <CheckCircle2 className="h-3 w-3" />
                "{latestSaveAsRequest.new_product_name}" Approved
              </span>
            )}
            {latestSaveAsRequest?.status === "rejected" && (
              <span
                className="text-[10px] font-bold text-red-700 bg-red-50 px-2 py-1 rounded border border-red-200 inline-flex items-center gap-1.5 uppercase tracking-wider w-fit"
                title={latestSaveAsRequest.rejection_reason || "Rejected by admin"}
              >
                <XCircle className="h-3 w-3" />
                "{latestSaveAsRequest.new_product_name}" Rejected
              </span>
            )}

            {/* Row 4: Project Target (if applicable) + HSN/SAC, side by side */}
            <div className="flex flex-wrap items-center gap-4 pt-1">
              {(isEngineBased || isMultiItemLooseProduct) && (
                <div className={`flex items-center gap-3 ${isLumpSum ? "opacity-50 pointer-events-none" : ""}`}>
                  <span className={`text-xs font-black uppercase tracking-tight ${isMultiItemLooseProduct ? "text-red-500" : "text-slate-500"}`}>
                    {isMultiItemLooseProduct ? "Project Target (Save As Required):" : "Project Target:"}
                  </span>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      className="h-8 w-24 text-xs font-black text-blue-600 border-blue-200 focus:ring-1 ring-blue-100 bg-white"
                      value={isMultiItemLooseProduct ? "" : displayQty}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value) || 0;
                        if (isLumpSum || isMultiItemLooseProduct) return;
                        setLocalTarget(Math.max(0, val));
                      }}

                      disabled={isVersionSubmitted || tableData.is_finalized || isMultiItemLooseProduct}
                      onBlur={async (e) => {
                        if (isMultiItemLooseProduct) return;
                        const newVal = parseFloat(e.target.value);
                        const currentVal = tableData.targetRequiredQty ?? 1;
                        if (isNaN(newVal) || newVal === currentVal || newVal < 0) { setLocalTarget(currentVal); return; }
                        try {
                          const updatedTd = { ...tableData, targetRequiredQty: newVal };
                          const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd, changed_fields: { targetRequiredQty: newVal } }) });
                          if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                        } catch (err) { console.error("Failed to update target qty", err); }
                      }}
                    />
                    <span className="text-xs font-black text-blue-600">
                      {isLumpSum ? "LS" : (isMultiItemLooseProduct ? "Unit" : (tableData.configBasis?.requiredUnitType || "Unit"))}
                    </span>
                  </div>
                  {isMultiItemLooseProduct && (
                    <span className="text-[10px] font-bold text-red-600 ml-2 bg-red-50 px-2 py-0.5 rounded border border-red-200">
                      Please use 'Save As' to convert this multi-item group into a Product.
                    </span>
                  )}

                  <div className="w-px self-stretch bg-slate-200 mx-1 hidden sm:block" />
                </div>
              )}

              <EditableHsnSac
                tableData={tableData}
                onUpdate={async (hsn, sac) => {
                  try {
                    const updatedTd = { ...tableData, hsn_code: hsn, sac_code: sac, hsn_sac_type: hsn ? 'hsn' : (sac ? 'sac' : null), hsn_sac_code: hsn || sac || "" };
                    const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, {
                      method: "PUT",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ table_data: updatedTd })
                    });
                    if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                  } catch (err) { console.error("Failed to save HSN/SAC", err); }
                }}
              />
            </div>

            {showDescriptionField && (
              <div className="relative flex-1 min-w-[300px] pt-1"
                onMouseEnter={(e) => {
                  if (tableData.finalize_description) {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setTooltipPos({ x: rect.left, y: rect.bottom + 5 });
                    setShowDescTooltip(true);
                  }
                }}
                onMouseLeave={() => setShowDescTooltip(false)}
              >
                {/* Bold / colour capable description (formatting is for on-screen only; PDF/Excel use the plain text) */}
                <RichDescriptionEditor
                  placeholder="Enter product description..."
                  className="w-full hover:bg-white"
                  textClassName="text-xs font-normal text-slate-700"
                  value={tableData.finalize_description || ""}
                  disabled={isVersionSubmitted}
                  onFocus={() => { void checkBudgetEarly(); }}
                  onCommit={async (newDesc) => {
                    if (newDesc === (tableData.finalize_description || "")) return;
                    try {
                      const updatedTd = { ...tableData, finalize_description: newDesc };
                      const resp = await apiFetch(`/api/boq-items/${boqItem.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ table_data: updatedTd, changed_fields: { finalize_description: newDesc } }) });
                      if (resp.ok) { setBoqItems((prev: BOMItem[]) => prev.map((i: BOMItem) => i.id === boqItem.id ? { ...i, table_data: updatedTd } : i)); }
                    } catch (err) { console.error("Failed to save description", err); }
                  }}
                />
                {showDescTooltip && tableData.finalize_description && (
                  <div className="fixed bg-gray-900 text-white text-[10px] rounded px-3 py-2 shadow-lg z-50 max-w-xs break-words font-medium" style={{ left: `${tooltipPos.x}px`, top: `${tooltipPos.y}px` }}>
                    {tableData.finalize_description}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Items Table */}
      {isExpanded && (
        <>
          <div className="overflow-x-auto">
            <table className="border-collapse text-xs min-w-full">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className="border px-1 py-2 text-center w-8 text-gray-400" title="Drag to reorder"><GripVertical className="h-3 w-3 mx-auto" /></th>
                  <th className="border px-2 py-2 text-left font-semibold w-10">Sl</th>
                  <th className="border px-1 py-1 text-center w-12 font-semibold">Image</th>
                  <th className="border px-2 py-2 text-left font-semibold w-64">Item</th>
                  {!isCompactView && <th className="border px-2 py-2 text-left font-semibold w-24">Project Area</th>}
                  {!isCompactView && <th className="border px-2 py-2 text-left font-semibold w-32">Shop</th>}
                  {!isCompactView && <th className="border px-2 py-2 text-left font-semibold w-[300px]">Description</th>}
                  <th className="border px-2 py-2 text-center font-semibold w-16">Unit</th>
                  <th className="border px-2 py-2 text-center font-semibold w-20">Qty/{tableData.configBasis?.requiredUnitType || "Sqf"}</th>
                  <th className="border px-2 py-2 text-center font-semibold w-24">Required Qty</th>
                  {!isCompactView && <th className="border px-2 py-2 text-center font-semibold w-24">Round off</th>}
                  <th className="border px-2 py-2 text-center font-semibold w-24">Rate/{tableData.configBasis?.requiredUnitType || "Unit"}</th>
                  <th className="border px-2 py-2 text-center font-semibold w-28 text-green-700">Amount</th>
                  <th className="border px-2 py-2 text-center font-semibold w-16">Action</th>
                </tr>
              </thead>
              <tbody>
                {renderLines.length === 0
                  ? <tr><td colSpan={12} className="text-center py-4 text-gray-500 italic">No items. Click "+ Add Item" to add one.</td></tr>
                  : renderLines
                    .map((item, originalIdx) => ({ ...item, originalIdx }))
                    .filter(item => itemCategoryFilter === "all" || item.category === itemCategoryFilter)
                    .map((item: any) => (
                      <BoqItemRow
                        key={item.itemKey || `${boqItem.id}-${item.originalIdx}`}
                        item={item} itemIdx={item.originalIdx} boqItem={boqItem}
                        tableData={tableData} isEngineBased={isEngineBased} isVersionSubmitted={isVersionSubmitted}
                        amendRatesActive={amendRatesActive} bomButtonsEnabled={bomButtonsEnabled}
                        getEditedValue={getEditedValue} updateEditedField={updateEditedField}
                        handleDeleteRow={handleCardDeleteRow} checkBudgetEarly={checkBudgetEarly}
                        handleSaveProject={handleSaveProject}
                        isDraggable={!isVersionSubmitted && !tableData.is_finalized}
                        isDragOver={dragOverIdx === item.originalIdx}
                        onDragStart={() => { dragIdxRef.current = item.originalIdx; }}
                        onDragOver={() => setDragOverIdx(item.originalIdx)}
                        onDrop={() => {
                          setDragOverIdx(null);
                          const from = dragIdxRef.current;
                          if (from === null || from === item.originalIdx) return;
                          dragIdxRef.current = null;
                          const newOrder = [...renderLines];
                          const [moved] = newOrder.splice(from, 1);
                          newOrder.splice(item.originalIdx, 0, moved);
                          handleRowReorder(newOrder);
                        }}
                        mismatch={mismatches?.find(m => m.index === (isEngineBased ? item._materialIdx : item._s11Idx) && m.type === (isEngineBased ? 'materialLine' : 'step11'))}
                        isCompactView={isCompactView}
                        comments={comments}
                        users={users}
                        currentUser={currentUser}
                        onAddComment={onAddComment}
                        selectedVersionId={selectedVersionId}
                        isBifProd={isBifProd}
                        totalItems={renderLines.length}
                        onOrdinalChange={(toIdx: number) => {
                          if (toIdx === item.originalIdx) return;
                          const newOrder = [...renderLines];
                          const [moved] = newOrder.splice(item.originalIdx, 1);
                          newOrder.splice(toIdx, 0, moved);
                          handleRowReorder(newOrder);
                        }}
                        onBomShopRateSubmitted={() => {
                          loadBoqItemsAndEdits();
                          onBomShopRateChangeSubmitted?.();
                        }}
                        bomShopRateRequests={bomShopRateRequests}
                        refreshComments={refreshComments}
                      />
                    ))
                }
              </tbody>
              <tfoot className="bg-gray-50/50 border-t-2 border-gray-200">
                <tr className="text-gray-600 font-medium">
                  <td colSpan={isCompactView ? 8 : 11} className="border px-2 py-1 text-right uppercase tracking-wider text-[10px]">Material Sub-total</td>
                  <td className="border px-2 py-1 text-right">₹{totalAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  <td className="border px-2 py-1"></td>
                </tr>
                {useStandardRate && Math.abs(roundOffAdjustment) >= 0.01 && (
                  <tr className="text-gray-500 italic">
                    <td colSpan={isCompactView ? 8 : 11} className="border px-2 py-1 text-right uppercase tracking-wider text-[10px]">Rounding Adjustment</td>
                    <td className="border px-2 py-1 text-right">{roundOffAdjustment > 0 ? "+" : ""}₹{roundOffAdjustment.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="border px-2 py-1"></td>
                  </tr>
                )}
                {!useStandardRate && !tableData.vendor_quote_id && (() => {
                  const targetQty = calculationTarget;
                  const displayRate = Number(ratePerUnit.toFixed(2));
                  const logicalTotal = targetQty * displayRate;
                  const roundOff = logicalTotal - totalAmount;

                  if (Math.abs(roundOff) < 0.01) return null;

                  return (
                    <tr className="text-gray-500 italic">
                      <td colSpan={isCompactView ? 8 : 11} className="border px-2 py-1 text-right uppercase tracking-wider text-[10px]">Round Off (Adjustment)</td>
                      <td className="border px-2 py-1 text-right">{roundOff > 0 ? "+" : ""}₹{roundOff.toFixed(2)}</td>
                      <td className="border px-2 py-1"></td>
                    </tr>
                  );
                })()}
                <tr className="font-bold bg-blue-50/20 text-blue-900">
                  <td colSpan={isCompactView ? 8 : 11} className="border px-2 py-1.5 text-right uppercase tracking-wider text-[10px]">Grand Total</td>
                  <td className="border px-2 py-1.5 text-right bg-blue-50/30">
                    ₹{grandTotalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                  <td className="border px-2 py-1.5"></td>
                </tr>
              </tfoot>
            </table>
          </div>
          {(isEngineBased || step11Items.length > 0) && (
            <div className="bg-gray-50 px-4 py-2 flex justify-end border-t border-gray-200">
              <div className="flex items-center gap-4">
                <span className="text-xs font-bold text-gray-500 uppercase">Rate per {tableData.configBasis?.requiredUnitType || "Unit"}:</span>
                <span className="text-sm font-extrabold text-blue-700 border-b-2 border-blue-600">₹{ratePerUnit.toFixed(2)}</span>
              </div>
            </div>
          )}
        </>
      )}

      <SaveConfirmDialog
        open={showSaveConfirm}
        onOpenChange={setShowSaveConfirm}
        productName={productName}
        items={pendingManualItems}
        isSubmitting={isSubmittingSave}
        onConfirm={handleConfirmSave}
      />
      <SaveUpdateQuantitiesPrompt
        open={showSaveUpdatePrompt}
        onOpenChange={setShowSaveUpdatePrompt}
        onConfirm={() => setShowSaveEditWizard(true)}
      />
      <SaveAsWizardDialog
        mode="save"
        open={showSaveEditWizard}
        onOpenChange={setShowSaveEditWizard}
        sourceProductName={productName}
        items={wizardItems}
        preDeletedIndexes={wizardPreDeletedIndexes}
        isSubmitting={isSubmittingSave}
        existingProductNames={existingProductNamesInVersion}
        onSubmit={() => { }}
        onSubmitSave={handleSubmitSaveEdit}
        productId={tableData.product_id}
      />
      <SaveAsWizardDialog
        mode="save_as"
        open={showSaveAsWizard}
        onOpenChange={setShowSaveAsWizard}
        sourceProductName={productName}
        items={wizardItems}
        preDeletedIndexes={wizardPreDeletedIndexes}
        isSubmitting={isSubmittingSave}
        existingProductNames={existingProductNamesInVersion}
        onSubmit={handleSubmitSaveAs}
      />

      <DeleteConfirmationDialog
        isOpen={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        onConfirm={performDelete}
        title="Delete this product?"
        permanentDelete={true}
        requireJustification={!!(boqItem as any).copied_from_item_id}
      />

      <IndicateReasonDialog
        open={showIndicateReasonDialog}
        onOpenChange={setShowIndicateReasonDialog}
        onConfirm={handleConfirmIndicateReason}
        targetLabel={productName}
      />
    </div>
  );
}, (prevProps, nextProps) => {
  const prevExpanded = prevProps.expandedProductIds.has(prevProps.boqItem.id);
  const nextExpanded = nextProps.expandedProductIds.has(nextProps.boqItem.id);

  // editedFields is keyed by itemKey (`${boqItem.id}-engine-N` / `${boqItem.id}-manual-N`),
  // never by boqItem.id directly, so comparing editedFields[boqItem.id] always compared {} to {}
  // and never detected real edits (rate changes, rate_amendment_status, etc). Compare every
  // entry whose key belongs to this boqItem (prefix match) instead.
  const prefix = `${prevProps.boqItem.id}-`;
  const prevOwn: Record<string, any> = {};
  const nextOwn: Record<string, any> = {};
  for (const k of Object.keys(prevProps.editedFields)) {
    if (k.startsWith(prefix) || k === prevProps.boqItem.id) prevOwn[k] = prevProps.editedFields[k];
  }
  for (const k of Object.keys(nextProps.editedFields)) {
    if (k.startsWith(prefix) || k === nextProps.boqItem.id) nextOwn[k] = nextProps.editedFields[k];
  }

  // Only re-render if the boqItem data itself changed, or its expanded state, or if dragging state changed
  return (
    prevProps.boqItem.table_data === nextProps.boqItem.table_data &&
    prevExpanded === nextExpanded &&
    prevProps.isVersionSubmitted === nextProps.isVersionSubmitted &&
    prevProps.isCardDragOver === nextProps.isCardDragOver &&
    prevProps.isCompactView === nextProps.isCompactView &&
    prevProps.bomButtonsEnabled === nextProps.bomButtonsEnabled &&
    // Check if any edited field belonging to this specific product changed
    JSON.stringify(prevOwn) === JSON.stringify(nextOwn)
  );
});