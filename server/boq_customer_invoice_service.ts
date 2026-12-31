/**
 * =====================================================================
 * BOQ CUSTOMER SALES INVOICE AUTOMATION SERVICE (Additive, Customer-Only)
 * ---------------------------------------------------------------------
 * Strictly scoped to CUSTOMER SALES INVOICES generated from finalized BOQ
 * items and project/site-report progress.
 *
 * Guarantees:
 * - Zero writes to bom/boq/po/delivery/supplier tables.
 * - Reuses `boq_invoice_drafts` for local BOQ draft persistence.
 * - NEVER pushes anything to Zoho Books automatically. Zoho Books API is
 *   called ONLY when the user explicitly triggers `sendDraftToZohoBooks`.
 * =====================================================================
 */

import { ceilQty } from "../shared/ceilQty";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { query } from "./db/client";
import { archiveService } from "./archive_service";
import { zohoApiRequest, ZOHO_BOOKS_ORGANIZATION_ID } from "./zoho/api_client";
import { isZohoConfigured } from "./zoho/token_service";

const num = (v: any): number => {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const isoDate = (v: any): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;

export class BoqInvoiceError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function ensureDraftTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS boq_invoice_drafts (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      form JSONB NOT NULL,
      total_estimate NUMERIC NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      zoho_invoice_id TEXT,
      zoho_invoice_number TEXT,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      pushed_at TIMESTAMPTZ
    )
  `);
}

// ---------------------------------------------------------------------------
// BOQ Calculation Engine (mirrors FinalizeBoq.tsx & client/src/lib/boqCalc.ts)
// ---------------------------------------------------------------------------

function computeBoqLines(basis: any, lines: any[], targetRequiredQty: number) {
  const safeBasis = basis || {};
  const safeLines = Array.isArray(lines) ? lines : [];
  const base = Number(safeBasis.baseRequiredQty) || 1;
  const target = Number(targetRequiredQty) || 0;
  const defaultW = Number(safeBasis.wastagePctDefault ?? 0) / 100;

  let grandTotal = 0;
  for (const l of safeLines) {
    const baseQty = Number(l.baseQty) || 0;
    const applyW = l.applyWastage !== false;
    const applyR = l.applyRounding !== false;
    const rowWRaw = l.wastagePct !== undefined ? Number(l.wastagePct) : NaN;
    const rowW = !Number.isNaN(rowWRaw) ? rowWRaw / 100 : undefined;
    const wastagePctUsed = applyW ? (rowW !== undefined ? rowW : defaultW) : 0;

    const wastageQty = baseQty * wastagePctUsed;
    const isFrozenQty =
      l.freezeAndEdit === true ||
      l.freezeAndEdit === "true" ||
      l.freezeAndEdit === 1 ||
      l.freeze_and_edit === true ||
      l.freeze_and_edit === "true" ||
      l.freeze_and_edit === 1;
    const effectiveQtyAtBasis = baseQty + wastageQty;
    const roundedQtyAtBasis = applyR ? ceilQty(effectiveQtyAtBasis) : effectiveQtyAtBasis;
    const perUnitQty = base > 0 ? roundedQtyAtBasis / base : 0;

    const scaledQty = isFrozenQty ? roundedQtyAtBasis : perUnitQty * target;
    const roundOffQty = isFrozenQty ? roundedQtyAtBasis : applyR ? ceilQty(scaledQty) : scaledQty;

    const supplyRate = Number(l.supplyRate) || 0;
    const installRate = Number(l.installRate) || 0;
    const supplyAmount = Number((roundOffQty * supplyRate).toFixed(2));
    const installAmount = Number((roundOffQty * installRate).toFixed(2));
    grandTotal += Number((supplyAmount + installAmount).toFixed(2));
  }
  return { grandTotal };
}

function isAllLinesLs(td: any): boolean {
  const lines: any[] =
    Array.isArray(td?.materialLines) && td.materialLines.length > 0
      ? td.materialLines
      : Array.isArray(td?.step11_items)
        ? td.step11_items
        : [];
  return (
    lines.length > 0 &&
    lines.every((l: any) => String(l?.unit || "").trim().toLowerCase() === "ls")
  );
}

function computeBoqLsAware(basis: any, lines: any[], target: number) {
  const all: any[] = Array.isArray(lines) ? lines : [];
  const isLs = (l: any) => String(l?.unit || "").trim().toLowerCase() === "ls";
  const isFrozen = (l: any) =>
    l?.freezeAndEdit === true ||
    l?.freeze_and_edit === true ||
    l?.freezeAndEdit === "true" ||
    l?.freeze_and_edit === "true" ||
    l?.freezeAndEdit === 1 ||
    l?.freeze_and_edit === 1;

  const flatLs = all.filter((l) => isLs(l) && !isFrozen(l));
  if (flatLs.length === 0 || all.every(isLs)) {
    return computeBoqLines(basis, all, target);
  }
  const rest = all.filter((l) => !(isLs(l) && !isFrozen(l)));
  const res = computeBoqLines(basis, rest, target);
  const lsTotal = flatLs.reduce((sum: number, l: any) => {
    let rate = (Number(l.supplyRate) || 0) + (Number(l.installRate) || 0);
    if (
      l.original_rate !== undefined &&
      l.original_rate !== null &&
      l.rate_amendment_status !== "approved"
    ) {
      rate = Number(l.original_rate) || rate;
    }
    return sum + rate;
  }, 0);
  return { grandTotal: res.grandTotal + lsTotal };
}

function computeFinalizeItemMetrics(td: any, versionColumnConfig: any[]) {
  const step11 = Array.isArray(td?.step11_items) ? td.step11_items : [];
  let itemTotal = 0;
  let itemQty = 0;

  if (td?.targetRequiredQty !== undefined && td?.targetRequiredQty !== null) {
    if (td.materialLines) {
      const res = computeBoqLsAware(td.configBasis, td.materialLines, Number(td.targetRequiredQty));
      const manualTotal = step11
        .filter((it: any) => it.manual)
        .reduce(
          (s: number, it: any) =>
            s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)),
          0
        );
      itemTotal = res.grandTotal + manualTotal;
    } else {
      itemTotal = step11.reduce(
        (s: number, it: any) =>
          s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)),
        0
      );
    }
    itemQty = Number(td.targetRequiredQty) || 0;
  } else {
    itemTotal = step11.reduce(
      (s: number, it: any) =>
        s + (Number(it.qty) || 0) * (Number(it.supply_rate || 0) + Number(it.install_rate || 0)),
      0
    );
    itemQty = Number(step11[0]?.qty) || 0;
  }

  let finalRate = itemQty > 0 ? itemTotal / itemQty : itemTotal;
  const allLs = td?.is_lump_sum === true || isAllLinesLs(td);
  if (allLs) {
    itemQty = 1;
    itemTotal = td?.ls_frozen_total !== undefined ? Number(td.ls_frozen_total) : itemTotal;
    finalRate = itemTotal;
  }

  if (td?.use_standard_rate && td?.materialLines) {
    try {
      const baseQty = Number(td.configBasis?.baseRequiredQty || 1);
      const resBase = computeBoqLines(
        { ...td.configBasis, wastagePctDefault: 0 },
        td.materialLines.map((l: any) => ({ ...l, applyWastage: false })),
        baseQty
      );
      const savedTotalCost = Number(td.total_cost ?? td.configBasis?.total_cost ?? 0);
      finalRate = savedTotalCost > 0 ? savedTotalCost / baseQty : resBase.grandTotal / baseQty;
      itemTotal = finalRate * itemQty;
    } catch {
      // keep earlier computed value
    }
  } else if (td?.use_fixed_rate) {
    finalRate = Number(td.fixed_rate || 0);
    itemTotal = finalRate * itemQty;
  }

  // Unit & effective qty
  const isLumpSumUnit =
    allLs || String(td?.finalize_unit || td?.requiredUnitType || td?.unit || "").trim().toLowerCase() === "ls";
  const displayQty = isLumpSumUnit
    ? 1
    : td?.targetRequiredQty !== undefined && td?.targetRequiredQty !== null
      ? Number(td.targetRequiredQty) || 0
      : td?.finalize_qty !== undefined && td?.finalize_qty !== null
        ? Number(td.finalize_qty) || 0
        : Number(itemQty) || 0;

  const baseTotalValue = finalRate * displayQty;

  // Apply Finalize BOQ override rate if present
  const overrideType = td?.finalize_override_type === "percentage" ? "percentage" : "value";
  const overrideRateRaw = parseFloat(String(td?.finalize_override_rate ?? "0")) || 0;
  const effectiveOverrideRate =
    overrideType === "percentage" ? (finalRate * overrideRateRaw) / 100 : overrideRateRaw;
  const overrideMarkupTotal = effectiveOverrideRate * displayQty;
  const overrideTotalVal =
    overrideRateRaw !== 0
      ? overrideType === "percentage"
        ? baseTotalValue + overrideMarkupTotal
        : overrideMarkupTotal
      : baseTotalValue;

  // Evaluate custom Finalize BOQ columns if defined (so selling total matches Finalize BOQ)
  const itemCols: any[] =
    Array.isArray(td?.finalize_columns) && td.finalize_columns.length > 0
      ? td.finalize_columns
      : Array.isArray(versionColumnConfig)
        ? versionColumnConfig
        : [];
  const rowVals =
    (td?.finalize_column_values && (td.finalize_column_values[0] || td.finalize_column_values["0"])) || {};

  const rowCalc: Record<string, number> = {};
  let runningTotal = overrideTotalVal;
  let accumulator = 0;

  const resolveSrc = (src: string): number => {
    if (src === "Total Value (₹)") return baseTotalValue;
    if (src === "Rate / Unit") return finalRate;
    if (src === "Qty") return displayQty;
    if (src === "Override Rate") return effectiveOverrideRate;
    if (src === "Override Total") return overrideTotalVal;
    if (rowCalc[src] !== undefined) return rowCalc[src];
    return parseFloat(String(rowVals?.[src] || "0")) || 0;
  };

  for (const col of itemCols) {
    if (col?.isTotal) {
      runningTotal += accumulator;
      accumulator = 0;
      rowCalc[col.name] = runningTotal;
    } else if (col?.name) {
      let val = 0;
      const baseSource = col.baseSource;
      if (baseSource && baseSource !== "manual") {
        const bVal = resolveSrc(baseSource);
        const mult =
          col.multiplierSource && col.multiplierSource !== "manual"
            ? resolveSrc(col.multiplierSource)
            : Number(col.percentageValue || 0);
        const op = col.operator || "%";
        if (op === "%") val = bVal * (mult / 100);
        else if (op === "*") val = bVal * mult;
        else if (op === "/") val = mult !== 0 ? bVal / mult : 0;
        else val = bVal + mult;
      } else {
        val = parseFloat(String(rowVals?.[col.name] || "0")) || 0;
      }
      rowCalc[col.name] = val;
      accumulator += val;
    }
  }

  const grandCol = td?.finalize_grand_total_column || "Total Value (₹)";
  let boqSellingAmount = baseTotalValue;
  if (grandCol === "Override Total") boqSellingAmount = overrideTotalVal;
  else if (grandCol !== "Total Value (₹)" && rowCalc[grandCol] !== undefined) {
    boqSellingAmount = rowCalc[grandCol];
  } else if (overrideTotalVal !== baseTotalValue) {
    boqSellingAmount = overrideTotalVal;
  }

  // Fallback to computed_value only if engine total came out 0
  if (boqSellingAmount <= 0 && num(td?.computed_value) > 0) {
    boqSellingAmount = num(td.computed_value);
  }

  const safeQty = displayQty > 0 ? displayQty : 1;
  const boqAmount = round2(Math.max(0, boqSellingAmount));
  const boqRate = safeQty > 0 ? round2(boqAmount / safeQty) : round2(boqAmount);

  const unit = String(
    td?.finalize_unit ||
    td?.requiredUnitType ||
    td?.unit ||
    (step11[0]?.unit ? step11[0].unit : "Nos")
  ).trim();

  const hsnSac = String(td?.hsn_sac_code || td?.hsn_code || td?.sac_code || "").trim();

  return {
    boqQty: round2(safeQty),
    unit: unit || "Nos",
    boqRate,
    boqAmount,
    baseCostAmount: round2(baseTotalValue),
    grandTotalColumn: grandCol,
    hsnSac,
  };
}

// ---------------------------------------------------------------------------
// 1. PROJECT LIST & FINALIZED BOQ + SITE REPORT PROGRESS WORKSPACE
// ---------------------------------------------------------------------------

async function getProjectFinalizedVersion(projectId: string, explicitVersionId?: string) {
  const archivedVers = new Set(await archiveService.getArchivedItemIds("boq_versions"));
  const trashedVers = new Set(await archiveService.getTrashedItemIds("boq_versions"));

  const verRes = await query(
    `SELECT id, project_id, version_number, type, status, is_last_final, is_disabled,
            final_budget, final_revenue, column_config, created_at, updated_at
       FROM boq_versions
      WHERE project_id = $1 AND COALESCE(is_disabled, FALSE) = FALSE
      ORDER BY is_last_final DESC,
               CASE WHEN type = 'boq' THEN 0 WHEN type = 'bom' THEN 1 ELSE 2 END,
               CASE WHEN status = 'approved' THEN 0 ELSE 1 END,
               version_number DESC`,
    [projectId]
  );

  const versions = verRes.rows.filter((v) => !archivedVers.has(v.id) && !trashedVers.has(v.id));
  if (versions.length === 0) return { selected: null, available: [] };

  let selected = explicitVersionId ? versions.find((v) => v.id === explicitVersionId) : null;
  if (!selected) {
    // Strict priority: Final BOQ (`is_last_final`) -> Final BOM (`is_last_final`) -> Approved BOQ/BOM -> Latest version
    selected =
      versions.find((v) => v.type === "boq" && v.is_last_final) ||
      versions.find((v) => v.type === "bom" && v.is_last_final) ||
      versions.find((v) => v.status === "approved") ||
      versions[0];
  }
  return { selected, available: versions };
}

export async function listProjectsForCustomerBilling() {
  await ensureDraftTable();

  const [projRes, verRes, srRes, draftRes] = await Promise.all([
    query(`SELECT id, name, client, location, status, budget FROM boq_projects ORDER BY updated_at DESC NULLS LAST, name ASC`),
    query(`
      SELECT DISTINCT ON (project_id)
             id, project_id, version_number, type, status, is_last_final, final_revenue, updated_at
        FROM boq_versions
       WHERE COALESCE(is_disabled, FALSE) = FALSE
       ORDER BY project_id,
                is_last_final DESC,
                CASE WHEN type = 'boq' THEN 0 ELSE 1 END,
                CASE WHEN status = 'approved' THEN 0 ELSE 1 END,
                version_number DESC
    `),
    query(`
      SELECT sr.project_id,
             COUNT(DISTINCT sr.id)::int AS report_count,
             MAX(sr.report_date) AS latest_report_date,
             COUNT(srt.id)::int AS task_count,
             ROUND(COALESCE(AVG(srt.completion_percentage), 0), 1) AS avg_completion_pct
        FROM site_reports sr
        LEFT JOIN site_report_tasks srt ON srt.site_report_id = sr.id
       GROUP BY sr.project_id
    `),
    query(`
      SELECT id, status, total_estimate, form
        FROM boq_invoice_drafts
       WHERE status IN ('draft', 'pushed', 'pushing')
    `),
  ]);

  const verByProj = new Map<string, any>();
  for (const v of verRes.rows) verByProj.set(String(v.project_id), v);

  const srByProj = new Map<string, any>();
  for (const s of srRes.rows) srByProj.set(String(s.project_id), s);

  const billingByProj = new Map<string, { draftCount: number; pushedCount: number; billedTotal: number; draftTotal: number }>();
  for (const d of draftRes.rows) {
    const f = d.form || {};
    const pid = String(f.projectId || f.boqBilling?.projectId || "").trim();
    if (!pid) continue;
    const entry = billingByProj.get(pid) || { draftCount: 0, pushedCount: 0, billedTotal: 0, draftTotal: 0 };
    if (d.status === "pushed") {
      entry.pushedCount++;
      entry.billedTotal = round2(entry.billedTotal + num(d.total_estimate));
    } else {
      entry.draftCount++;
      entry.draftTotal = round2(entry.draftTotal + num(d.total_estimate));
    }
    billingByProj.set(pid, entry);
  }

  return projRes.rows.map((p) => {
    const v = verByProj.get(String(p.id));
    const s = srByProj.get(String(p.id));
    const b = billingByProj.get(String(p.id)) || { draftCount: 0, pushedCount: 0, billedTotal: 0, draftTotal: 0 };
    return {
      projectId: String(p.id),
      projectName: String(p.name || ""),
      client: String(p.client || ""),
      location: String(p.location || ""),
      status: String(p.status || ""),
      hasFinalizedVersion: Boolean(v?.is_last_final),
      versionId: v?.id || null,
      versionNumber: v?.version_number || null,
      versionType: v?.type || null,
      versionStatus: v?.status || null,
      siteReportCount: Number(s?.report_count || 0),
      siteTaskCount: Number(s?.task_count || 0),
      latestSiteReportDate: s?.latest_report_date || null,
      avgSiteProgressPct: s?.task_count > 0 ? Number(s.avg_completion_pct || 0) : null,
      draftCount: b.draftCount,
      pushedCount: b.pushedCount,
      billedTotal: b.billedTotal,
      draftTotal: b.draftTotal,
    };
  });
}

export async function getProjectBillingWorkspace(args: {
  projectId: string;
  versionId?: string;
  excludeDraftId?: string;
}) {
  await ensureDraftTable();

  const projRes = await query(
    `SELECT id, name, client, location, status, budget FROM boq_projects WHERE id = $1 LIMIT 1`,
    [args.projectId]
  );
  if (projRes.rows.length === 0) {
    throw new BoqInvoiceError("NOT_FOUND", "BOQ project not found.", 404);
  }
  const project = projRes.rows[0];

  const { selected: activeVer, available } = await getProjectFinalizedVersion(
    args.projectId,
    args.versionId
  );

  // Load finalized BOQ items for selected version
  let boqRows: any[] = [];
  if (activeVer) {
    const [itemsRes, archivedIds, trashedIds] = await Promise.all([
      query(
        `SELECT id, estimator, computed_value, table_data, created_at
           FROM boq_items
          WHERE version_id = $1 AND COALESCE(user_added, TRUE) = TRUE
          ORDER BY sort_order ASC, created_at ASC`,
        [activeVer.id]
      ),
      archiveService.getArchivedItemIds("boq_items"),
      archiveService.getTrashedItemIds("boq_items"),
    ]);
    const archSet = new Set(archivedIds);
    const trashSet = new Set(trashedIds);
    boqRows = itemsRes.rows.filter((r) => !archSet.has(r.id) && !trashSet.has(r.id));
  }

  // Load latest site reports & item-level task completion percentages
  const [srRes, srtRes, draftsRes] = await Promise.all([
    query(
      `SELECT id, report_date, summary, status
         FROM site_reports
        WHERE project_id = $1
        ORDER BY report_date DESC, created_at DESC`,
      [args.projectId]
    ),
    query(
      `SELECT srt.item_type, srt.item_id, srt.item_name, srt.completion_percentage,
              srt.status AS task_status, sr.report_date, sr.status AS report_status
         FROM site_report_tasks srt
         JOIN site_reports sr ON sr.id = srt.site_report_id
        WHERE sr.project_id = $1
        ORDER BY sr.report_date DESC, srt.created_at DESC`,
      [args.projectId]
    ),
    query(
      `SELECT * FROM boq_invoice_drafts
        WHERE status IN ('draft', 'pushed', 'pushing')
          AND (
            form->>'projectId' = $1
            OR form->'boqBilling'->>'projectId' = $1
            OR project_name = $2
          )
        ORDER BY updated_at DESC`,
      [args.projectId, project.name]
    ),
  ]);

  // Index latest / max site completion per item ID, product ID, and normalized name
  const progressByItemId = new Map<string, { pct: number; reportDate: any; matchedBy: string }>();
  const progressByProdId = new Map<string, { pct: number; reportDate: any; matchedBy: string }>();
  const progressByName = new Map<string, { pct: number; reportDate: any; matchedBy: string }>();

  for (const t of srtRes.rows) {
    const pct = Math.min(100, Math.max(0, Number(t.completion_percentage) || 0));
    const rawId = String(t.item_id || "").trim();
    const rawName = String(t.item_name || "").trim().toLowerCase();
    // Parse `boq-<boqItemId>-<idx>` generated by /api/boq-projects/:id/items
    const boqPrefixMatch = rawId.match(/^boq-(.+)-\d+$/);
    const bareItemId = boqPrefixMatch ? boqPrefixMatch[1] : rawId;

    if (bareItemId) {
      const prev = progressByItemId.get(bareItemId);
      if (!prev || pct > prev.pct) {
        progressByItemId.set(bareItemId, { pct, reportDate: t.report_date, matchedBy: "site_task_id" });
      }
    }
    if (rawId.startsWith("prod-")) {
      const pid = rawId.slice(5);
      const prev = progressByProdId.get(pid);
      if (!prev || pct > prev.pct) {
        progressByProdId.set(pid, { pct, reportDate: t.report_date, matchedBy: "site_product_id" });
      }
    }
    if (rawName) {
      const prev = progressByName.get(rawName);
      if (!prev || pct > prev.pct) {
        progressByName.set(rawName, { pct, reportDate: t.report_date, matchedBy: "site_item_name" });
      }
    }
  }

  // Index previous billed quantities & amounts per boqItemId across pushed + other local drafts
  const pushedByItem = new Map<string, { qty: number; amount: number }>();
  const draftByItem = new Map<string, { qty: number; amount: number }>();

  for (const d of draftsRes.rows) {
    if (args.excludeDraftId && d.id === args.excludeDraftId) continue;
    const f = d.form || {};
    const lines: any[] = Array.isArray(f.lineItems) ? f.lineItems : [];
    for (const li of lines) {
      const bid = String(li.boqItemId || "").trim();
      if (!bid) continue;
      const qty = num(li.quantity);
      const rate = num(li.rate);
      const amt = num(li.lineAmount) || round2(qty * rate);
      const targetMap = d.status === "pushed" ? pushedByItem : draftByItem;
      const prev = targetMap.get(bid) || { qty: 0, amount: 0 };
      targetMap.set(bid, { qty: round2(prev.qty + qty), amount: round2(prev.amount + amt) });
    }
  }

  const versionColumnConfig = Array.isArray(activeVer?.column_config)
    ? activeVer.column_config
    : [];

  const items = boqRows.map((row, idx) => {
    const td = typeof row.table_data === "string" ? JSON.parse(row.table_data) : row.table_data || {};
    if (td.computed_value === undefined && row.computed_value !== undefined) {
      td.computed_value = row.computed_value;
    }
    const metrics = computeFinalizeItemMetrics(td, versionColumnConfig);
    const title = String(td.product_name || row.estimator || `BOQ Item ${idx + 1}`).trim();
    const description = String(td.finalize_description || td.description || title).trim();

    // Site progress lookup
    const siteHit =
      progressByItemId.get(String(row.id)) ||
      (td.product_id ? progressByProdId.get(String(td.product_id)) : undefined) ||
      progressByName.get(title.toLowerCase()) ||
      null;
    const siteProgressPct = siteHit ? siteHit.pct : null;

    // Previous billed lookup
    const pushed = pushedByItem.get(String(row.id)) || { qty: 0, amount: 0 };
    const otherDrafts = draftByItem.get(String(row.id)) || { qty: 0, amount: 0 };
    const prevTotalQty = round2(pushed.qty + otherDrafts.qty);
    const prevTotalAmount = round2(pushed.amount + otherDrafts.amount);
    const prevBilledPct =
      metrics.boqAmount > 0
        ? Math.min(100, round2((prevTotalAmount / metrics.boqAmount) * 100))
        : metrics.boqQty > 0
          ? Math.min(100, round2((prevTotalQty / metrics.boqQty) * 100))
          : 0;

    const remainingAmount = Math.max(0, round2(metrics.boqAmount - prevTotalAmount));
    const remainingQty = Math.max(0, round2(metrics.boqQty - prevTotalQty));
    const remainingPct = Math.max(0, round2(100 - prevBilledPct));

    // Suggested current billing based on Site Report progress delta
    const suggestedPct =
      siteProgressPct !== null
        ? Math.max(0, Math.min(remainingPct, round2(siteProgressPct - prevBilledPct)))
        : 0;
    const suggestedQty = round2((metrics.boqQty * suggestedPct) / 100);
    const suggestedAmount = round2(suggestedQty * metrics.boqRate);

    return {
      sNo: idx + 1,
      boqItemId: String(row.id),
      itemName: title,
      description,
      category: String(td.category_name || td.category || ""),
      hsnSac: metrics.hsnSac,
      unit: metrics.unit,
      boqQty: metrics.boqQty,
      boqRate: metrics.boqRate,
      boqAmount: metrics.boqAmount,
      siteProgressPct,
      siteMatchedBy: siteHit?.matchedBy || "none",
      pushedBilledQty: pushed.qty,
      pushedBilledAmount: pushed.amount,
      otherDraftQty: otherDrafts.qty,
      otherDraftAmount: otherDrafts.amount,
      prevBilledQty: prevTotalQty,
      prevBilledAmount: prevTotalAmount,
      prevBilledPct,
      remainingQty,
      remainingAmount,
      remainingPct,
      suggestedPct,
      suggestedQty,
      suggestedAmount,
    };
  });

  const contractTotal = round2(items.reduce((s, it) => s + it.boqAmount, 0));
  const prevPushedTotal = round2(items.reduce((s, it) => s + it.pushedBilledAmount, 0));
  const prevDraftsTotal = round2(items.reduce((s, it) => s + it.otherDraftAmount, 0));
  const prevBilledTotal = round2(prevPushedTotal + prevDraftsTotal);
  const remainingContractTotal = Math.max(0, round2(contractTotal - prevBilledTotal));
  const siteMatchedCount = items.filter((it) => it.siteProgressPct !== null).length;
  const weightedSitePct =
    contractTotal > 0 && siteMatchedCount > 0
      ? round2(
        items.reduce((s, it) => s + it.boqAmount * ((it.siteProgressPct ?? 0) / 100), 0) /
        contractTotal *
        100
      )
      : null;

  return {
    project: {
      projectId: String(project.id),
      projectName: String(project.name),
      client: String(project.client || ""),
      location: String(project.location || ""),
      status: String(project.status || ""),
    },
    version: activeVer
      ? {
        id: String(activeVer.id),
        versionNumber: Number(activeVer.version_number),
        type: String(activeVer.type),
        status: String(activeVer.status),
        isLastFinal: Boolean(activeVer.is_last_final),
        updatedAt: activeVer.updated_at,
      }
      : null,
    availableVersions: available.map((v) => ({
      id: String(v.id),
      versionNumber: Number(v.version_number),
      type: String(v.type),
      status: String(v.status),
      isLastFinal: Boolean(v.is_last_final),
    })),
    siteReports: {
      count: srRes.rows.length,
      latestDate: srRes.rows[0]?.report_date || null,
      latestStatus: srRes.rows[0]?.status || null,
      latestSummary: srRes.rows[0]?.summary || "",
      matchedItemCount: siteMatchedCount,
      totalTaskRows: srtRes.rows.length,
      weightedProgressPct: weightedSitePct,
    },
    totals: {
      contractTotal,
      prevPushedTotal,
      prevDraftsTotal,
      prevBilledTotal,
      remainingContractTotal,
    },
    items,
    existingDrafts: draftsRes.rows.map(formatDraftListItem),
  };
}

// ---------------------------------------------------------------------------
// 2. LOCAL CUSTOMER INVOICE DRAFT CRUD (100% INSIDE BOQ SOFTWARE)
// ---------------------------------------------------------------------------

function formatDraftListItem(r: any) {
  const f = r.form || {};
  const bb = f.boqBilling || {};
  return {
    id: r.id,
    projectId: String(f.projectId || bb.projectId || ""),
    projectName: r.project_name || "",
    versionId: String(bb.versionId || ""),
    versionLabel: String(bb.versionLabel || ""),
    title: String(bb.title || f.invoiceNumber || "Customer Progress Invoice"),
    billingBasis: String(bb.billingBasis || "custom"),
    customerId: r.customer_id || "",
    customerName: r.customer_name || "",
    invoiceDate: f.date || (r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : ""),
    dueDate: f.dueDate || "",
    gstPct: num(bb.gstPct),
    subTotal: num(bb.subTotal),
    gstAmount: num(bb.gstAmount),
    totalEstimate: num(r.total_estimate),
    contractTotal: num(bb.contractTotal),
    prevBilledTotal: num(bb.prevBilledTotal),
    remainingTotalAfter: num(bb.remainingTotalAfter),
    lineCount: Array.isArray(f.lineItems) ? f.lineItems.length : 0,
    status: r.status || "draft",
    zohoInvoiceId: r.zoho_invoice_id || null,
    zohoInvoiceNumber: r.zoho_invoice_number || null,
    createdBy: r.created_by || "",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    pushedAt: r.pushed_at,
  };
}

export async function listBoqProgressDrafts(projectId?: string) {
  await ensureDraftTable();
  const params: any[] = [];
  let where = `WHERE status IN ('draft', 'pushed', 'pushing') AND (form->>'source' = 'boq_progress_automation' OR form->'boqBilling' IS NOT NULL)`;
  if (projectId) {
    params.push(projectId);
    where += ` AND (form->>'projectId' = $1 OR form->'boqBilling'->>'projectId' = $1)`;
  }
  const res = await query(
    `SELECT * FROM boq_invoice_drafts ${where} ORDER BY updated_at DESC LIMIT 500`,
    params
  );
  return res.rows.map(formatDraftListItem);
}

export async function getBoqProgressDraft(id: string) {
  await ensureDraftTable();
  const res = await query(`SELECT * FROM boq_invoice_drafts WHERE id = $1 LIMIT 1`, [id]);
  if (res.rows.length === 0) {
    throw new BoqInvoiceError("NOT_FOUND", "Invoice draft not found.", 404);
  }
  const r = res.rows[0];
  const companyProfile = await getCompanyInvoiceProfile();
  return {
    ...formatDraftListItem(r),
    form: r.form || {},
    companyProfile,
  };
}

export async function saveBoqProgressDraft(args: {
  id?: string;
  projectId: string;
  projectName: string;
  versionId?: string;
  versionLabel?: string;
  title?: string;
  billingBasis?: string;
  customerId?: string;
  customerName: string;
  invoiceDate?: string;
  paymentTerms?: string;
  dueDate?: string;
  gstPct?: number;
  taxId?: string;
  gstTreatment?: string;
  placeOfSupply?: string;
  orderNumber?: string;
  notes?: string;
  terms?: string;
  lineItems: any[];
  contractTotal?: number;
  prevBilledTotal?: number;
  userName?: string;
}) {
  await ensureDraftTable();

  const custName = String(args.customerName || "").trim();
  if (!custName) {
    throw new BoqInvoiceError("VALIDATION_ERROR", "Customer / Client name is required.", 400);
  }
  const cleanLines = (Array.isArray(args.lineItems) ? args.lineItems : [])
    .map((l: any) => {
      const qty = round2(num(l.quantity));
      const rate = round2(num(l.rate));
      const boqAmount = round2(num(l.boqAmount));
      const prevBilledAmount = round2(num(l.prevBilledAmount));
      const lineAmount = round2(qty * rate);
      return {
        boqItemId: String(l.boqItemId || ""),
        name: String(l.name || "").trim(),
        description: String(l.description || "").trim(),
        unit: String(l.unit || "Nos").trim(),
        hsn: String(l.hsn || "").trim(),
        boqQty: round2(num(l.boqQty)),
        boqRate: round2(num(l.boqRate)),
        boqAmount,
        siteProgressPct: l.siteProgressPct !== null && l.siteProgressPct !== undefined ? round2(num(l.siteProgressPct)) : null,
        prevBilledPct: round2(num(l.prevBilledPct)),
        prevBilledQty: round2(num(l.prevBilledQty)),
        prevBilledAmount,
        billPct: round2(num(l.billPct)),
        quantity: qty,
        rate,
        lineAmount,
        remainingAfter: Math.max(0, round2(boqAmount - prevBilledAmount - lineAmount)),
        taxId: String(l.taxId || args.taxId || ""),
      };
    })
    .filter((l) => l.name && l.quantity > 0);

  if (cleanLines.length === 0) {
    throw new BoqInvoiceError(
      "VALIDATION_ERROR",
      "Include at least one BOQ line item with Current Qty > 0.",
      400
    );
  }

  const subTotal = round2(cleanLines.reduce((s, l) => s + l.lineAmount, 0));
  const gstPct = Math.max(0, num(args.gstPct));
  const gstAmount = round2((subTotal * gstPct) / 100);
  const grandTotal = round2(subTotal + gstAmount);

  const contractTotal = round2(num(args.contractTotal));
  const prevBilledTotal = round2(num(args.prevBilledTotal));
  const remainingTotalAfter = Math.max(0, round2(contractTotal - prevBilledTotal - subTotal));

  const formPayload = {
    source: "boq_progress_automation",
    projectId: args.projectId,
    projectName: args.projectName,
    customerId: String(args.customerId || ""),
    customerName: custName,
    date: isoDate(args.invoiceDate) || new Date().toISOString().slice(0, 10),
    paymentTerms: args.paymentTerms !== undefined ? String(args.paymentTerms) : "30",
    dueDate: isoDate(args.dueDate) || "",
    orderNumber: String(args.orderNumber || "").trim(),
    gstTreatment: String(args.gstTreatment || ""),
    placeOfSupply: String(args.placeOfSupply || ""),
    notes: String(args.notes || ""),
    terms: String(args.terms || ""),
    lineItems: cleanLines,
    boqBilling: {
      projectId: args.projectId,
      versionId: args.versionId || "",
      versionLabel: args.versionLabel || "",
      title: String(args.title || "Customer Progress Invoice").trim(),
      billingBasis: args.billingBasis || "site_progress",
      gstPct,
      taxId: String(args.taxId || ""),
      subTotal,
      gstAmount,
      grandTotal,
      contractTotal,
      prevBilledTotal,
      remainingTotalAfter,
    },
  };

  if (args.id) {
    const upd = await query(
      `UPDATE boq_invoice_drafts
          SET customer_id = $2,
              customer_name = $3,
              project_name = $4,
              form = $5::jsonb,
              total_estimate = $6,
              updated_at = NOW()
        WHERE id = $1 AND status = 'draft'
        RETURNING *`,
      [
        args.id,
        String(args.customerId || ""),
        custName.slice(0, 200),
        String(args.projectName || "").slice(0, 200),
        JSON.stringify(formPayload),
        grandTotal,
      ]
    );
    if (upd.rows.length === 0) {
      throw new BoqInvoiceError(
        "CONFLICT",
        "Draft not found or already pushed to Zoho Books (pushed drafts cannot be edited).",
        409
      );
    }
    return getBoqProgressDraft(args.id);
  }

  const newId = randomUUID();
  await query(
    `INSERT INTO boq_invoice_drafts
       (id, customer_id, customer_name, project_name, form, total_estimate, status, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'draft', $7)`,
    [
      newId,
      String(args.customerId || ""),
      custName.slice(0, 200),
      String(args.projectName || "").slice(0, 200),
      JSON.stringify(formPayload),
      grandTotal,
      args.userName || "User",
    ]
  );
  return getBoqProgressDraft(newId);
}

export async function duplicateBoqProgressDraft(id: string, userName?: string) {
  const orig = await getBoqProgressDraft(id);
  const f = orig.form || {};
  const bb = f.boqBilling || {};
  return saveBoqProgressDraft({
    projectId: String(f.projectId || bb.projectId || ""),
    projectName: orig.projectName,
    versionId: bb.versionId,
    versionLabel: bb.versionLabel,
    title: `${bb.title || "Customer Invoice"} (Copy)`,
    billingBasis: bb.billingBasis,
    customerId: orig.customerId,
    customerName: orig.customerName,
    invoiceDate: new Date().toISOString().slice(0, 10),
    paymentTerms: f.paymentTerms,
    dueDate: f.dueDate,
    gstPct: bb.gstPct,
    taxId: bb.taxId,
    gstTreatment: f.gstTreatment,
    placeOfSupply: f.placeOfSupply,
    orderNumber: f.orderNumber,
    notes: f.notes,
    terms: f.terms,
    lineItems: f.lineItems || [],
    contractTotal: bb.contractTotal,
    prevBilledTotal: bb.prevBilledTotal,
    userName,
  });
}

export async function deleteBoqProgressDraft(id: string) {
  await ensureDraftTable();
  const res = await query(
    `DELETE FROM boq_invoice_drafts WHERE id = $1 AND status = 'draft' RETURNING id`,
    [id]
  );
  if (res.rows.length === 0) {
    throw new BoqInvoiceError(
      "CONFLICT",
      "Draft not found or already pushed to Zoho Books.",
      409
    );
  }
  return { deleted: true, id };
}

// ---------------------------------------------------------------------------
// 3. ZOHO-STYLE TAX INVOICE DRAFT TEMPLATE PDF & PREVIEW (OFFLINE IN BOQ)
// ---------------------------------------------------------------------------

function fmtInr(n: number) {
  return `Rs. ${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface CompanyInvoiceProfile {
  name: string;
  addressLine1: string;
  addressLine2: string;
  cityStateZip: string;
  country: string;
  stateName: string;
  stateCode: string;
  gstin: string;
  email: string;
  phone: string;
}

const DEFAULT_COMPANY_PROFILE: CompanyInvoiceProfile = {
  name: "Concept Trunk Interiors",
  addressLine1: "12/36, Indira Gandhi Street",
  addressLine2: "Medavakkam",
  cityStateZip: "Chennai, Tamil Nadu - 600100",
  country: "India",
  stateName: "Tamil Nadu",
  stateCode: "TN",
  gstin: "33ASOPS5560M1Z1",
  email: "sp@ctint.in",
  phone: "9176145155",
};

let cachedCompanyProfile: { at: number; orgKey: string; profile: CompanyInvoiceProfile } | null = null;

export async function getCompanyInvoiceProfile(): Promise<CompanyInvoiceProfile> {
  const orgId = ZOHO_BOOKS_ORGANIZATION_ID || "default";
  if (cachedCompanyProfile && cachedCompanyProfile.orgKey === orgId && Date.now() - cachedCompanyProfile.at < 10 * 60 * 1000) {
    return cachedCompanyProfile.profile;
  }
  if (isZohoConfigured() && ZOHO_BOOKS_ORGANIZATION_ID) {
    try {
      const r = await zohoApiRequest(`/organizations/${encodeURIComponent(ZOHO_BOOKS_ORGANIZATION_ID)}`);
      const o = r.data?.organization;
      if (r.ok && o) {
        const a = o.address || {};
        const cityParts = [a.city, a.state, a.zip].filter(Boolean);
        const profile: CompanyInvoiceProfile = {
          name: String(o.name || DEFAULT_COMPANY_PROFILE.name),
          addressLine1: String(a.street_address1 || DEFAULT_COMPANY_PROFILE.addressLine1),
          addressLine2: String(a.street_address2 || DEFAULT_COMPANY_PROFILE.addressLine2),
          cityStateZip: cityParts.length > 0 ? `${a.city || ""}, ${a.state || ""} - ${a.zip || ""}`.replace(/^,\s*|,\s*-\s*$/g, "") : DEFAULT_COMPANY_PROFILE.cityStateZip,
          country: String(a.country || "India"),
          stateName: String(a.state || "Tamil Nadu"),
          stateCode: String(a.state_code || "TN"),
          gstin: String(o.tax_id_value || o.gst_no || DEFAULT_COMPANY_PROFILE.gstin),
          email: String(o.email || DEFAULT_COMPANY_PROFILE.email),
          phone: String(o.phone || DEFAULT_COMPANY_PROFILE.phone),
        };
        cachedCompanyProfile = { at: Date.now(), orgKey: orgId, profile };
        return profile;
      }
    } catch {
      // fall through to safe fallback
    }
  }
  return DEFAULT_COMPANY_PROFILE;
}

function loadCompanyLogoDataUri(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "client", "public", "logo.png"),
    path.resolve(process.cwd(), "dist", "public", "logo.png"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const b64 = fs.readFileSync(p).toString("base64");
        return `data:image/png;base64,${b64}`;
      }
    } catch {
      // try next
    }
  }
  return null;
}

function twoDigitsToWords(n: number): string {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  if (n < 20) return ones[n] || "";
  return `${tens[Math.floor(n / 10)]}${n % 10 ? " " + ones[n % 10] : ""}`.trim();
}

function integerToIndianWords(numVal: number): string {
  const n = Math.floor(Math.max(0, numVal));
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const hundred = Math.floor((n % 1000) / 100);
  const rem = n % 100;
  if (crore > 0) parts.push(`${crore > 99 ? integerToIndianWords(crore) : twoDigitsToWords(crore)} Crore`);
  if (lakh > 0) parts.push(`${twoDigitsToWords(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigitsToWords(thousand)} Thousand`);
  if (hundred > 0) parts.push(`${twoDigitsToWords(hundred)} Hundred`);
  if (rem > 0) parts.push(twoDigitsToWords(rem));
  return parts.join(" ").trim();
}

function amountToInrWords(amount: number): string {
  const safe = round2(Math.max(0, amount));
  const rupees = Math.floor(safe);
  const paise = Math.round((safe - rupees) * 100);
  const rupeeText = `Indian Rupee ${integerToIndianWords(rupees)}`;
  return paise > 0
    ? `${rupeeText} and ${twoDigitsToWords(paise)} Paise Only`
    : `${rupeeText} Only`;
}

export async function renderProgressDraftPdfBuffer(id: string) {
  const draft = await getBoqProgressDraft(id);
  const company = draft.companyProfile || (await getCompanyInvoiceProfile());
  const logoUri = loadCompanyLogoDataUri();
  const f = draft.form || {};
  const bb = f.boqBilling || {};
  const lines: any[] = Array.isArray(f.lineItems) ? f.lineItems : [];

  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 12;
  const contentW = pageWidth - marginX * 2;

  // Outer clean document frame top border
  doc.setDrawColor(190, 196, 205);
  doc.setLineWidth(0.25);

  // --- Header Band: Logo + Company Details (Left) | TAX INVOICE Title (Right) ---
  let headerRightX = marginX;
  if (logoUri) {
    // logo.png is 377x212 (1.778:1)
    doc.addImage(logoUri, "PNG", marginX, 11, 32, 18);
    headerRightX = marginX + 36;
  }

  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text(company.name, headerRightX, 15);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  const addrLine = [company.addressLine1, company.addressLine2].filter(Boolean).join(", ");
  doc.text(addrLine, headerRightX, 19.5);
  doc.text(`${company.cityStateZip}, ${company.country}`, headerRightX, 23.5);
  doc.text(`GSTIN: ${company.gstin}  |  Ph: ${company.phone}  |  ${company.email}`, headerRightX, 27.5);

  // Right side Invoice Heading
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text("TAX INVOICE", pageWidth - marginX, 16, { align: "right" });

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(79, 70, 229);
  doc.text(
    draft.status === "pushed"
      ? `ZOHO INV # ${draft.zohoInvoiceNumber || draft.zohoInvoiceId}`
      : "BOQ PROFORMA / LOCAL DRAFT",
    pageWidth - marginX,
    21.5,
    { align: "right" }
  );
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(`Ref: ${draft.title}`, pageWidth - marginX, 26, { align: "right" });

  // Horizontal separator
  doc.setDrawColor(30, 41, 59);
  doc.setLineWidth(0.4);
  doc.line(marginX, 32, pageWidth - marginX, 32);

  // --- Framed 2-Column Bill To & Invoice Metadata Grid ---
  const boxY = 34;
  const boxH = 22;
  const halfW = contentW / 2;
  doc.setDrawColor(190, 196, 205);
  doc.setLineWidth(0.2);
  doc.rect(marginX, boxY, contentW, boxH);
  doc.line(marginX + halfW, boxY, marginX + halfW, boxY + boxH);

  // Left: Bill To
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text("BILL TO", marginX + 3, boxY + 4.5);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(String(draft.customerName || "-").slice(0, 45), marginX + 3, boxY + 9.5);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(51, 65, 85);
  doc.text(
    `Project: ${String(draft.projectName || "-").slice(0, 44)}`,
    marginX + 3,
    boxY + 14.5
  );
  const placeSup = f.placeOfSupply ? `${f.placeOfSupply}` : `${company.stateName} (${company.stateCode})`;
  doc.text(
    `BOQ Ref: ${draft.versionLabel || "-"}  |  Place of Supply: ${placeSup}`,
    marginX + 3,
    boxY + 19
  );

  // Right: Invoice Details
  const metaX = marginX + halfW + 3;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text("INVOICE DETAILS", metaX, boxY + 4.5);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(`Draft / Ref No:`, metaX, boxY + 9.5);
  doc.text(String(draft.title || "-").slice(0, 28), pageWidth - marginX - 3, boxY + 9.5, { align: "right" });

  doc.text(`Invoice Date:`, metaX, boxY + 14);
  doc.text(draft.invoiceDate || "-", pageWidth - marginX - 3, boxY + 14, { align: "right" });

  doc.text(`Payment Terms:`, metaX, boxY + 18.5);
  const termsLbl = f.paymentTerms === "0" ? "Due on Receipt" : f.paymentTerms ? `Net ${f.paymentTerms} Days` : (draft.dueDate || "Net 30 Days");
  doc.text(termsLbl, pageWidth - marginX - 3, boxY + 18.5, { align: "right" });

  // --- Line Items Table ---
  autoTable(doc, {
    startY: boxY + boxH + 4,
    margin: { left: marginX, right: marginX },
    head: [["#", "Item & Description", "HSN/SAC", "BOQ Qty", "Prev %", "Curr %", "Curr Qty", "Unit", "Rate", "Amount"]],
    body: lines.map((l, idx) => [
      idx + 1,
      l.description && l.description !== l.name ? `${l.name}\n${l.description}` : l.name,
      l.hsn || "-",
      `${num(l.boqQty)}`,
      `${num(l.prevBilledPct).toFixed(1)}%`,
      `${num(l.billPct).toFixed(1)}%`,
      `${num(l.quantity)}`,
      l.unit || "Nos",
      fmtInr(num(l.rate)),
      fmtInr(num(l.lineAmount) || num(l.quantity) * num(l.rate)),
    ]),
    theme: "grid",
    styles: {
      font: "helvetica",
      fontSize: 7.3,
      cellPadding: 2,
      textColor: [20, 25, 35],
      lineColor: [200, 206, 214],
      lineWidth: 0.15,
      overflow: "linebreak",
    },
    headStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: "bold",
      lineColor: [100, 116, 139],
      lineWidth: 0.25,
    },
    columnStyles: {
      0: { cellWidth: 7, halign: "center" },
      1: { cellWidth: 54 },
      2: { cellWidth: 16, halign: "center" },
      3: { cellWidth: 13, halign: "right" },
      4: { cellWidth: 12, halign: "right" },
      5: { cellWidth: 12, halign: "right" },
      6: { cellWidth: 13, halign: "right" },
      7: { cellWidth: 11, halign: "center" },
      8: { cellWidth: 23, halign: "right" },
      9: { cellWidth: 25, halign: "right" },
    },
    didDrawPage: (d) => {
      const totalPages = (doc.internal as any).getNumberOfPages();
      doc.setFontSize(7);
      doc.setTextColor(120, 125, 135);
      doc.text(
        `${company.name} — ${draft.status === "pushed" ? `Zoho Invoice ${draft.zohoInvoiceNumber}` : "BOQ Customer Draft (Not yet synced to Zoho Books)"}`,
        marginX,
        pageHeight - 6
      );
      doc.text(`Page ${d.pageNumber} of ${totalPages}`, pageWidth - marginX, pageHeight - 6, { align: "right" });
    },
  });

  let y = ((doc as any).lastAutoTable?.finalY || 120) + 5;
  if (y > pageHeight - 65) {
    doc.addPage();
    y = 14;
  }

  // --- Bottom Summary Block: Left (Words + RA Progress Summary + Notes/Terms) | Right (Tax Split + Total + Signatory) ---
  const subTotal = num(bb.subTotal);
  const gstPct = num(bb.gstPct);
  const gstAmount = num(bb.gstAmount);
  const posRaw = String(f.placeOfSupply || company.stateCode || "TN").trim().toUpperCase();
  const isInterState = posRaw !== "" && posRaw !== company.stateCode.toUpperCase() && posRaw !== "33" && !posRaw.includes("TAMIL");

  const cgstAmt = isInterState ? 0 : round2(gstAmount / 2);
  const sgstAmt = isInterState ? 0 : round2(gstAmount - cgstAmt);
  const igstAmt = isInterState ? gstAmount : 0;

  // Left block width 104mm, Right totals width 78mm
  const leftW = 104;
  const rightX = marginX + leftW + 4;
  const rightW = contentW - leftW - 4;

  // Left: Total in Words & RA Contract Summary
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text("TOTAL IN WORDS", marginX, y + 3);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  const wordsLines = doc.splitTextToSize(amountToInrWords(draft.totalEstimate), leftW);
  doc.text(wordsLines, marginX, y + 7.5);

  const raY = y + 7.5 + wordsLines.length * 4 + 3;
  doc.setDrawColor(210, 215, 222);
  doc.setFillColor(248, 250, 252);
  doc.rect(marginX, raY, leftW, 20, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7.5);
  doc.setTextColor(51, 65, 85);
  doc.text("BOQ CONTRACT BILLING SUMMARY (RA TRACKER)", marginX + 2.5, raY + 4.5);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.8);
  doc.text(`Finalized BOQ Contract Value: ${fmtInr(num(bb.contractTotal))}`, marginX + 2.5, raY + 9);
  doc.text(`Previously Billed Value: ${fmtInr(num(bb.prevBilledTotal))}`, marginX + 2.5, raY + 13.5);
  doc.setFont("helvetica", "bold");
  doc.text(`Remaining Balance After This Bill: ${fmtInr(num(bb.remainingTotalAfter))}`, marginX + 2.5, raY + 18);

  // Right: Tax & Totals Table Box
  let ty = y;
  const rowH = 5.5;
  const drawTotalRow = (label: string, val: string, bold = false, fill = false) => {
    doc.setDrawColor(205, 212, 220);
    if (fill) {
      doc.setFillColor(241, 245, 249);
      doc.rect(rightX, ty, rightW, rowH + 1, "FD");
    } else {
      doc.rect(rightX, ty, rightW, rowH);
    }
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(bold ? 9 : 8);
    doc.setTextColor(15, 23, 42);
    doc.text(label, rightX + 2.5, ty + 4);
    doc.text(val, rightX + rightW - 2.5, ty + 4, { align: "right" });
    ty += fill ? rowH + 1 : rowH;
  };

  drawTotalRow("Sub Total (Taxable)", fmtInr(subTotal));
  if (gstPct > 0) {
    if (isInterState) {
      drawTotalRow(`IGST (${gstPct}%)`, fmtInr(igstAmt));
    } else {
      drawTotalRow(`CGST (${gstPct / 2}%)`, fmtInr(cgstAmt));
      drawTotalRow(`SGST (${gstPct / 2}%)`, fmtInr(sgstAmt));
    }
  }
  drawTotalRow("Grand Total", fmtInr(draft.totalEstimate), true, true);

  // Authorized Signatory Box under Totals
  const sigY = Math.max(ty + 4, raY);
  doc.setDrawColor(205, 212, 220);
  doc.rect(rightX, sigY, rightW, 20);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(`For ${company.name}`, rightX + rightW / 2, sigY + 4.5, { align: "center" });
  doc.setFont("helvetica", "bold");
  doc.text("Authorised Signatory", rightX + rightW / 2, sigY + 17.5, { align: "center" });

  // Notes & Terms at bottom if present
  let footY = Math.max(raY + 24, sigY + 24);
  if (f.notes || f.terms) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(71, 85, 105);
    if (f.notes) {
      const nl = doc.splitTextToSize(`Notes: ${String(f.notes)}`, contentW);
      doc.text(nl, marginX, footY);
      footY += nl.length * 3.5 + 2;
    }
    if (f.terms) {
      const tl = doc.splitTextToSize(`Terms & Conditions: ${String(f.terms)}`, contentW);
      doc.text(tl, marginX, footY);
    }
  }

  return {
    filename: `Customer_Invoice_Draft_${(draft.projectName || "BOQ").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40)}.pdf`,
    buffer: Buffer.from(doc.output("arraybuffer")),
  };
}

// ---------------------------------------------------------------------------
// 4. EXPLICIT MANUAL "SEND TO ZOHO BOOKS" PUSH
// ---------------------------------------------------------------------------

export async function sendDraftToZohoBooks(args: {
  draftId: string;
  customerId?: string;
  customerName?: string;
  taxId?: string;
  markAsSent?: boolean;
  userName?: string;
}) {
  await ensureDraftTable();
  if (!isZohoConfigured() || !ZOHO_BOOKS_ORGANIZATION_ID) {
    throw new BoqInvoiceError(
      "ZOHO_NOT_CONFIGURED",
      "Zoho Books is not configured on the server. Your draft remains saved safely inside BOQ.",
      503
    );
  }

  // Atomically claim the draft to guarantee no duplicate invoice is created in Zoho Books
  const claimedRes = await query(
    `UPDATE boq_invoice_drafts
        SET status = 'pushing', updated_at = NOW()
      WHERE id = $1 AND status = 'draft'
      RETURNING *`,
    [args.draftId]
  );
  const row = claimedRes.rows[0];
  if (!row) {
    throw new BoqInvoiceError(
      "CONFLICT",
      "Draft was not found or has already been sent to Zoho Books.",
      409
    );
  }

  try {
    const f = row.form || {};
    const bb = f.boqBilling || {};
    const finalCustomerId = String(args.customerId || row.customer_id || "").trim();
    if (!finalCustomerId) {
      throw new BoqInvoiceError(
        "CUSTOMER_REQUIRED",
        "Select a Zoho Books customer before sending this draft to Zoho Books.",
        400
      );
    }

    const lineItems = (Array.isArray(f.lineItems) ? f.lineItems : [])
      .map((l: any) => {
        const li: any = {
          name: String(l.name || "").trim().slice(0, 100),
          description: String(l.description || "").trim().slice(0, 2000),
          quantity: num(l.quantity),
          rate: num(l.rate),
        };
        if (l.unit) li.unit = String(l.unit).trim();
        if (l.hsn) li.hsn_or_sac = String(l.hsn).trim();
        const tid = String(args.taxId || l.taxId || bb.taxId || "").trim();
        if (tid) li.tax_id = tid;
        return li;
      })
      .filter((l: any) => l.name && l.quantity > 0);

    if (lineItems.length === 0) {
      throw new BoqInvoiceError(
        "VALIDATION_ERROR",
        "Cannot send to Zoho Books: draft has no line items with quantity > 0.",
        400
      );
    }

    const payload: any = {
      customer_id: finalCustomerId,
      line_items: lineItems,
    };
    const dt = isoDate(f.date);
    const due = isoDate(f.dueDate);
    if (dt) payload.date = dt;
    if (f.paymentTerms !== undefined && f.paymentTerms !== "" && f.paymentTerms !== "custom" && Number.isFinite(Number(f.paymentTerms))) {
      payload.payment_terms = Number(f.paymentTerms);
    } else if (due) {
      payload.due_date = due;
    }
    const ref = String(f.orderNumber || row.project_name || "").trim();
    if (ref) payload.reference_number = ref.slice(0, 100);
    if (f.gstTreatment) payload.gst_treatment = String(f.gstTreatment);
    if (f.placeOfSupply) payload.place_of_supply = String(f.placeOfSupply);
    if (f.notes) payload.notes = String(f.notes).slice(0, 5000);
    if (f.terms) payload.terms = String(f.terms).slice(0, 5000);

    const zohoRes = await zohoApiRequest(`/invoices`, { method: "POST", body: payload });
    if (!zohoRes.ok) {
      throw new BoqInvoiceError(
        "ZOHO_REJECTED",
        zohoRes.data?.message || "Zoho Books rejected the customer invoice.",
        zohoRes.status >= 400 && zohoRes.status < 600 ? zohoRes.status : 502
      );
    }

    const inv = zohoRes.data?.invoice || {};
    let markedAsSent = false;
    if (args.markAsSent === true && inv.invoice_id) {
      const sentRes = await zohoApiRequest(`/invoices/${encodeURIComponent(inv.invoice_id)}/status/sent`, {
        method: "POST",
      });
      markedAsSent = sentRes.ok;
    }

    await query(
      `UPDATE boq_invoice_drafts
          SET status = 'pushed',
              customer_id = $2,
              customer_name = COALESCE(NULLIF($3, ''), customer_name),
              zoho_invoice_id = $4,
              zoho_invoice_number = $5,
              pushed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [
        row.id,
        finalCustomerId,
        String(args.customerName || "").slice(0, 200),
        String(inv.invoice_id || ""),
        String(inv.invoice_number || ""),
      ]
    );

    return {
      ok: true,
      draftId: row.id,
      zohoInvoiceId: String(inv.invoice_id || ""),
      zohoInvoiceNumber: String(inv.invoice_number || ""),
      total: num(inv.total),
      markedAsSent,
    };
  } catch (err) {
    // Revert 'pushing' lock back to local 'draft' so user never loses their draft on failure
    await query(
      `UPDATE boq_invoice_drafts SET status = 'draft', updated_at = NOW() WHERE id = $1 AND status = 'pushing'`,
      [args.draftId]
    ).catch(() => { });
    throw err;
  }
}