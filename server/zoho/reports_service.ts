/**
 * =====================================================================
 * ZOHO BOOKS REPORTING SERVICE (server-side only, strictly READ-ONLY)
 * ---------------------------------------------------------------------
 * Reuses server/zoho/api_client.ts (token refresh + org context).
 * Never exposes OAuth secrets, refresh tokens, or raw auth headers.
 *
 * Features:
 * - India Financial Year (April–March) & IST date preset resolution
 * - Automatic Zoho pagination (page_context.has_more_page)
 * - Rate-limit (429 / code 44 / 45) & transient 5xx retry with backoff
 * - Short-lived per-org in-memory cache (90s TTL, bypassed on ?refresh=1)
 * - Server-side filtering, sorting, and pagination + full-export mode
 * =====================================================================
 */

import {
  zohoApiRequest,
  ZOHO_BOOKS_ORGANIZATION_ID,
} from "./api_client";
import { isZohoConfigured } from "./token_service";
import { getCurrentZohoOrgId } from "./org_connection";
import { query } from "../db/client";

const docDetailCache = new Map<string, { sig: string; data: any }>();

function splitGstTaxList(taxes: any[] = [], lineItems: any[] = []) {
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  let cess = 0;

  const consume = (arr: any[]) => {
    for (const t of arr) {
      const name = String(t?.tax_name || t?.tax_specific_type || "").toLowerCase();
      const amt = num(t?.tax_amount);
      if (name.includes("cgst")) cgst = round2(cgst + amt);
      else if (name.includes("sgst") || name.includes("utgst")) sgst = round2(sgst + amt);
      else if (name.includes("igst")) igst = round2(igst + amt);
      else if (name.includes("cess")) cess = round2(cess + amt);
    }
  };

  if (Array.isArray(taxes) && taxes.length > 0) {
    consume(taxes);
  } else if (Array.isArray(lineItems)) {
    for (const li of lineItems) {
      if (Array.isArray(li?.line_item_taxes)) consume(li.line_item_taxes);
    }
  }
  return { cgst, sgst, igst, cess };
}

async function fetchDocDetailsBatched<T>(
  docs: any[],
  idField: string,
  endpointPrefix: string,
  payloadKey: string,
  maxDocs = 120
): Promise<{ details: T[]; truncated: boolean; totalCount: number }> {
  const totalCount = docs.length;
  const slice = docs.slice(0, maxDocs);
  const truncated = totalCount > maxDocs;
  const scope = cacheScopePrefix();
  const out: T[] = [];

  for (let i = 0; i < slice.length; i += 4) {
    const batch = slice.slice(i, i + 4);
    const results = await Promise.all(
      batch.map(async (d) => {
        const id = String(d[idField]);
        const sig = String(d.last_modified_time || d.updated_time || d.total || "");
        const key = `${scope}:${payloadKey}:${id}`;
        const hit = docDetailCache.get(key);
        if (hit && hit.sig === sig) return hit.data as T;
        const res = await zohoReportGet(`${endpointPrefix}/${encodeURIComponent(id)}`);
        const detail = res?.[payloadKey];
        if (detail) {
          docDetailCache.set(key, { sig, data: detail });
          if (docDetailCache.size > 1500) {
            const firstKey = docDetailCache.keys().next().value;
            if (firstKey) docDetailCache.delete(firstKey);
          }
        }
        return detail as T;
      })
    );
    for (const r of results) if (r) out.push(r);
    if (i + 4 < slice.length) await sleep(180);
  }
  return { details: out, truncated, totalCount };
}

export type ReportSourceType =
  | "zoho_api"
  | "zoho_derived"
  | "boq_local"
  | "unavailable";

export interface DateWindow {
  fromDate: string; // YYYY-MM-DD
  toDate: string;   // YYYY-MM-DD
  label: string;
}

export interface ReportFilters {
  dateRange?: string;
  startDate?: string;
  endDate?: string;
  financialYear?: string;
  customerId?: string;
  vendorId?: string;
  projectId?: string;
  itemId?: string;
  status?: string;
  gstType?: string;
  branchId?: string;
  search?: string;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  exportAll?: boolean;
  refresh?: boolean;
}

export interface ReportColumn {
  header: string;
  key: string;
  format?: "currency" | "date" | "number" | "text" | "percentage" | "status";
  align?: "left" | "right" | "center";
  width?: number;
}

export interface SummaryCard {
  label: string;
  value: number | string;
  format?: "currency" | "number" | "percentage" | "text";
  subtext?: string;
  tone?: "default" | "positive" | "negative" | "warning" | "info";
}

export interface ReportResult {
  reportId: string;
  title: string;
  description: string;
  sourceType: ReportSourceType;
  sourceLabel: string;
  dateWindow: DateWindow;
  fetchedAt: string;
  cached: boolean;
  columns: ReportColumn[];
  summaryCards: SummaryCard[];
  records: any[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  totalsRow?: Record<string, any>;
  hierarchical?: boolean;
  note?: string;
  unavailable?: boolean;
  unavailableReason?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const num = (v: any): number => {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
};

const round2 = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Current date in IST (Asia/Kolkata, UTC+5:30) as YYYY-MM-DD */
export function getIstToday(now = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function lastDayOfMonth(year: number, month1to12: number): string {
  const d = new Date(Date.UTC(year, month1to12, 0));
  return d.toISOString().slice(0, 10);
}

/**
 * Resolves standard presets + Indian Financial Year (April–March) into [fromDate, toDate].
 */
export function resolveReportDateWindow(
  dateRange?: string,
  startDate?: string,
  endDate?: string,
  financialYear?: string
): DateWindow {
  const today = getIstToday();
  const [yStr, mStr] = today.split("-");
  const y = Number(yStr);
  const m = Number(mStr); // 1..12

  // Explicit custom start/end
  if ((dateRange === "custom" || startDate || endDate) && (startDate || endDate)) {
    const from = startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? startDate : `${y}-04-01`;
    const to = endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : today;
    return {
      fromDate: from <= to ? from : to,
      toDate: from <= to ? to : from,
      label: `${from} to ${to}`,
    };
  }

  // Explicit Financial Year dropdown override (e.g. "2026-2027" or "2025-2026")
  if (financialYear && financialYear !== "all" && /^\d{4}-\d{4}$/.test(financialYear)) {
    const startYear = Number(financialYear.slice(0, 4));
    return {
      fromDate: `${startYear}-04-01`,
      toDate: `${startYear + 1}-03-31`,
      label: `FY ${startYear}-${String(startYear + 1).slice(2)}`,
    };
  }

  const r = (dateRange || "this_fy").trim().toLowerCase();

  // Month preset: month_YYYY-MM
  const monthMatch = r.match(/^(?:month_)?(\d{4})[-_](\d{1,2})$/);
  if (monthMatch) {
    const yy = Number(monthMatch[1]);
    const mm = Number(monthMatch[2]);
    const mPad = String(mm).padStart(2, "0");
    return {
      fromDate: `${yy}-${mPad}-01`,
      toDate: lastDayOfMonth(yy, mm),
      label: `${yy}-${mPad}`,
    };
  }

  // Indian FY starts April 1
  const currentFyStartYear = m >= 4 ? y : y - 1;

  switch (r) {
    case "today":
      return { fromDate: today, toDate: today, label: "Today" };
    case "yesterday": {
      const yd = addDaysYmd(today, -1);
      return { fromDate: yd, toDate: yd, label: "Yesterday" };
    }
    case "this_week":
    case "7days": {
      const d = new Date(`${today}T00:00:00Z`);
      const dayOfWeek = d.getUTCDay(); // 0=Sun..6=Sat
      const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
      const from = r === "7days" ? addDaysYmd(today, -6) : addDaysYmd(today, mondayOffset);
      return { fromDate: from, toDate: today, label: r === "7days" ? "Last 7 Days" : "This Week" };
    }
    case "this_month":
      return {
        fromDate: `${yStr}-${mStr}-01`,
        toDate: lastDayOfMonth(y, m),
        label: "This Month",
      };
    case "last_month": {
      const lmYear = m === 1 ? y - 1 : y;
      const lmMonth = m === 1 ? 12 : m - 1;
      const lmPad = String(lmMonth).padStart(2, "0");
      return {
        fromDate: `${lmYear}-${lmPad}-01`,
        toDate: lastDayOfMonth(lmYear, lmMonth),
        label: "Last Month",
      };
    }
    case "this_quarter": {
      // India FY Quarters: Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar
      const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1;
      const qEndMonth = qStartMonth + 2;
      return {
        fromDate: `${y}-${String(qStartMonth).padStart(2, "0")}-01`,
        toDate: lastDayOfMonth(y, qEndMonth),
        label: "This Quarter",
      };
    }
    case "last3months":
    case "90days":
      return {
        fromDate: addDaysYmd(today, -90),
        toDate: today,
        label: "Last 3 Months",
      };
    case "last6months":
      return {
        fromDate: addDaysYmd(today, -180),
        toDate: today,
        label: "Last 6 Months",
      };
    case "this_fy":
    case "this_year":
      return {
        fromDate: `${currentFyStartYear}-04-01`,
        toDate: `${currentFyStartYear + 1}-03-31`,
        label: `This Financial Year (FY ${currentFyStartYear}-${String(currentFyStartYear + 1).slice(2)})`,
      };
    case "prev_fy":
    case "last_year": {
      const prevStart = currentFyStartYear - 1;
      return {
        fromDate: `${prevStart}-04-01`,
        toDate: `${prevStart + 1}-03-31`,
        label: `Previous Financial Year (FY ${prevStart}-${String(prevStart + 1).slice(2)})`,
      };
    }
    case "all":
      return {
        fromDate: "2020-04-01",
        toDate: today,
        label: "All Time (Since Apr 2020)",
      };
    default:
      return {
        fromDate: `${currentFyStartYear}-04-01`,
        toDate: `${currentFyStartYear + 1}-03-31`,
        label: `FY ${currentFyStartYear}-${String(currentFyStartYear + 1).slice(2)}`,
      };
  }
}

// ---------------------------------------------------------------------------
// In-memory short-TTL cache (scoped per Zoho org context)
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 90 * 1000; // 90 seconds
const META_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const cache = new Map<string, { expiresAt: number; fetchedAt: string; value: any }>();

function cacheScopePrefix(): string {
  const ctxOrg = getCurrentZohoOrgId();
  return ctxOrg !== null ? `org:${ctxOrg}` : `global:${ZOHO_BOOKS_ORGANIZATION_ID || "none"}`;
}

async function cachedCall<T>(
  key: string,
  ttlMs: number,
  bypassCache: boolean,
  loader: () => Promise<T>
): Promise<{ value: T; cached: boolean; fetchedAt: string }> {
  const fullKey = `${cacheScopePrefix()}:${key}`;
  const now = Date.now();
  if (!bypassCache) {
    const hit = cache.get(fullKey);
    if (hit && now < hit.expiresAt) {
      return { value: hit.value as T, cached: true, fetchedAt: hit.fetchedAt };
    }
  }
  const value = await loader();
  const fetchedAt = new Date().toISOString();
  cache.set(fullKey, { expiresAt: now + ttlMs, fetchedAt, value });
  // Keep cache bounded
  if (cache.size > 300) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  return { value, cached: false, fetchedAt };
}

// ---------------------------------------------------------------------------
// Zoho Books safe GET + pagination + error classification
// ---------------------------------------------------------------------------

export class ZohoReportError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 500) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function assertZohoReady(): void {
  const ctxOrg = getCurrentZohoOrgId();
  if (ctxOrg === null && (!isZohoConfigured() || !ZOHO_BOOKS_ORGANIZATION_ID)) {
    throw new ZohoReportError(
      "ZOHO_NOT_CONFIGURED",
      "Zoho Books integration is not configured on the server. Contact an administrator.",
      503
    );
  }
}

export async function zohoReportGet(path: string): Promise<any> {
  assertZohoReady();
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: { ok: boolean; status: number; data: any };
    try {
      res = await zohoApiRequest(path);
    } catch (e: any) {
      const msg = String(e?.message || "");
      if (msg === "ZOHO_NOT_CONFIGURED" || msg === "ZOHO_NOT_CONNECTED") {
        throw new ZohoReportError(msg, "Zoho Books is not connected for this organization.", 503);
      }
      if (msg === "ZOHO_AUTH_FAILED") {
        throw new ZohoReportError(msg, "Zoho Books OAuth token refresh failed. Please re-authorize.", 503);
      }
      if (attempt === maxAttempts) {
        throw new ZohoReportError("ZOHO_UNAVAILABLE", "Unable to reach Zoho Books API.", 502);
      }
      await sleep(700 * attempt);
      continue;
    }

    if (res.ok) return res.data;

    const zCode = Number(res.data?.code);
    const zMsg = String(res.data?.message || `Zoho HTTP ${res.status}`);

    // Rate limit (429 or Zoho code 44 / 45)
    if (res.status === 429 || zCode === 44 || zCode === 45) {
      if (attempt === maxAttempts) {
        throw new ZohoReportError(
          "ZOHO_RATE_LIMITED",
          "Zoho Books API rate limit reached. Please wait a moment and try again.",
          429
        );
      }
      await sleep(1500 * attempt);
      continue;
    }

    // Transient server error
    if (res.status >= 500) {
      if (attempt === maxAttempts) {
        throw new ZohoReportError("ZOHO_UNAVAILABLE", `Zoho Books returned HTTP ${res.status}.`, 502);
      }
      await sleep(800 * attempt);
      continue;
    }

    if (res.status === 401 || res.status === 403 || zCode === 57) {
      throw new ZohoReportError(
        "ZOHO_SCOPE_MISSING",
        `Zoho Books permission denied (${zMsg}). Check OAuth scopes.`,
        403
      );
    }

    if (res.status === 404) {
      throw new ZohoReportError("ZOHO_NOT_SUPPORTED", zMsg, 404);
    }

    throw new ZohoReportError("ZOHO_API_ERROR", zMsg, res.status >= 400 ? res.status : 502);
  }
}

/**
 * Fetches all pages from a standard Zoho Books list endpoint (maxPages cap for safety).
 */
async function fetchAllZohoList(
  basePath: string,
  arrayKey: string,
  maxPages = 20
): Promise<any[]> {
  const out: any[] = [];
  const sep = basePath.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(120);
    const data = await zohoReportGet(`${basePath}${sep}per_page=200&page=${page}`);
    const rows = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
    out.push(...rows);
    if (!data?.page_context?.has_more_page) break;
  }
  return out;
}

/**
 * Fetches all pages from a Zoho /reports/* endpoint where rows can live either
 * directly under `arrayKey` OR wrapped inside `[{ [nestedKey]: [...] }]`.
 */
async function fetchZohoReportRows(
  basePath: string,
  arrayKey: string,
  nestedKey?: string,
  maxPages = 15
): Promise<any[]> {
  const out: any[] = [];
  const sep = basePath.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(120);
    const data = await zohoReportGet(`${basePath}${sep}per_page=200&page=${page}`);
    const container = data?.[arrayKey];
    if (Array.isArray(container)) {
      if (nestedKey) {
        for (const group of container) {
          if (Array.isArray(group?.[nestedKey])) {
            out.push(...group[nestedKey]);
          }
        }
      } else {
        out.push(...container);
      }
    }
    if (!data?.page_context?.has_more_page) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Org Capabilities & Filter Metadata
// ---------------------------------------------------------------------------

export async function getZohoOrgCapabilities(refresh = false) {
  const { value, cached, fetchedAt } = await cachedCall(
    "org_capabilities",
    META_CACHE_TTL_MS,
    refresh,
    async () => {
      assertZohoReady();
      const [orgRes, branchesRes, customers, vendors, items] = await Promise.all([
        zohoReportGet(`/organizations/${encodeURIComponent(ZOHO_BOOKS_ORGANIZATION_ID)}`).catch(() => null),
        zohoReportGet(`/branches`).catch(() => ({ branches: [] })),
        fetchAllZohoList(`/contacts?contact_type=customer`, "contacts", 10).catch(() => []),
        fetchAllZohoList(`/contacts?contact_type=vendor`, "contacts", 10).catch(() => []),
        fetchAllZohoList(`/items`, "items", 10).catch(() => []),
      ]);
      const o = orgRes?.organization || {};
      return {
        connected: Boolean(orgRes?.organization),
        organization: {
          id: o.organization_id || ZOHO_BOOKS_ORGANIZATION_ID,
          name: o.name || "Connected Organization",
          country: o.country || "India",
          currencyCode: o.currency_code || "INR",
          currencySymbol: o.currency_symbol || "₹",
          fiscalYearStartMonth: o.fiscal_year_start_month || "april",
          isGstRegistered: Boolean(o.is_registered_for_gst),
          gstIn: o.tax_id_value || "",
          state: o.address?.state || "",
          isEstimateEnabled: o.is_estimate_enabled !== false,
          isPurchaseOrderEnabled: o.is_purchaseorder_enabled !== false,
          isSalesOrderEnabled: Boolean(o.is_salesorder_enabled),
        },
        branches: (branchesRes?.branches || []).map((b: any) => ({
          id: String(b.branch_id),
          name: String(b.branch_name || b.branch_id),
        })),
        customers: customers.map((c: any) => ({
          id: String(c.contact_id),
          name: String(c.contact_name || ""),
          gstin: c.gst_no || "",
        })),
        vendors: vendors.map((v: any) => ({
          id: String(v.contact_id),
          name: String(v.contact_name || ""),
          gstin: v.gst_no || "",
        })),
        items: items.map((i: any) => ({
          id: String(i.item_id),
          name: String(i.name || ""),
          sku: i.sku || "",
        })),
        // Live verified capability flags for the catalog
        unavailableReports: [
          "gstr-1",
          "gstr-3b",
          "gstr-9",
          "detailed-general-ledger",
          "account-transactions",
        ],
      };
    }
  );
  return { ...value, cached, fetchedAt };
}

// ---------------------------------------------------------------------------
// Generic filter / sort / paginate helper (with full export support)
// ---------------------------------------------------------------------------

function applyFilterSortPaginate(
  rows: any[],
  filters: ReportFilters,
  searchableKeys: string[],
  defaultSortKey?: string,
  defaultSortDir: "asc" | "desc" = "desc"
) {
  let out = rows;
  const search = (filters.search || "").trim().toLowerCase();
  if (search) {
    out = out.filter((r) =>
      searchableKeys.some((k) => String(r[k] ?? "").toLowerCase().includes(search))
    );
  }

  const sortBy = filters.sortBy || defaultSortKey;
  const sortDir = filters.sortDir || defaultSortDir;
  if (sortBy) {
    out = [...out].sort((a, b) => {
      const av = a[sortBy];
      const bv = b[sortBy];
      const an = typeof av === "number" ? av : Number.isFinite(Number(av)) && av !== "" && av !== null ? Number(av) : null;
      const bn = typeof bv === "number" ? bv : Number.isFinite(Number(bv)) && bv !== "" && bv !== null ? Number(bv) : null;
      if (an !== null && bn !== null) {
        return sortDir === "asc" ? an - bn : bn - an;
      }
      const as = String(av ?? "").toLowerCase();
      const bs = String(bv ?? "").toLowerCase();
      if (as < bs) return sortDir === "asc" ? -1 : 1;
      if (as > bs) return sortDir === "asc" ? 1 : -1;
      return 0;
    });
  }

  const total = out.length;
  const pageSize = filters.exportAll ? Math.max(total, 1) : Math.min(Math.max(Number(filters.pageSize) || 25, 5), 200);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = filters.exportAll ? 1 : Math.min(Math.max(Number(filters.page) || 1, 1), totalPages);
  const paged = filters.exportAll ? out : out.slice((page - 1) * pageSize, page * pageSize);

  return {
    allFiltered: out,
    records: paged,
    pagination: { page, pageSize, total, totalPages },
  };
}

// ---------------------------------------------------------------------------
// Hierarchical statement flattener (P&L, Balance Sheet, Cash Flow, Trial Balance)
// ---------------------------------------------------------------------------

interface FlatAccountRow {
  id: string;
  account_name: string;
  account_code: string;
  amount: number;
  debit?: number;
  credit?: number;
  depth: number;
  row_type: "section" | "account" | "subtotal" | "total";
}

function flattenStatementNodes(nodes: any[], depth = 0, out: FlatAccountRow[] = []): FlatAccountRow[] {
  if (!Array.isArray(nodes)) return out;
  for (const node of nodes) {
    if (!node) continue;
    const hasChildren = Array.isArray(node.account_transactions) && node.account_transactions.length > 0;
    const label = node.name || node.total_label || node.account_type || "";
    if (hasChildren) {
      if (label) {
        out.push({
          id: `${depth}-${label}-${out.length}`,
          account_name: label,
          account_code: node.account_code || "",
          amount: round2(num(node.total)),
          depth,
          row_type: depth === 0 ? "section" : "subtotal",
        });
      }
      flattenStatementNodes(node.account_transactions, depth + 1, out);
      if (node.total_label && node.total_label !== label) {
        out.push({
          id: `${depth}-tot-${node.total_label}-${out.length}`,
          account_name: node.total_label,
          account_code: "",
          amount: round2(num(node.total)),
          depth,
          row_type: depth === 0 ? "total" : "subtotal",
        });
      }
    } else if (label) {
      out.push({
        id: String(node.account_id || `${depth}-${label}-${out.length}`),
        account_name: label,
        account_code: node.account_code || "",
        amount: round2(num(node.total)),
        depth,
        row_type: node.total_label ? "total" : "account",
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Specific Zoho Report Builders
// ---------------------------------------------------------------------------

function matchBranch(itemBranchId: any, itemBranchName: any, filterBranchId?: string): boolean {
  if (!filterBranchId || filterBranchId === "all") return true;
  return String(itemBranchId || "") === filterBranchId || String(itemBranchName || "") === filterBranchId;
}

export async function runZohoReport(reportId: string, filters: ReportFilters): Promise<ReportResult> {
  const dw = resolveReportDateWindow(
    filters.dateRange,
    filters.startDate,
    filters.endDate,
    filters.financialYear
  );
  const qs = `from_date=${dw.fromDate}&to_date=${dw.toDate}`;
  const bypass = Boolean(filters.refresh);

  // Unavailable reports (verified against Zoho Books API v3 for this org)
  const UNAVAILABLE: Record<string, { title: string; reason: string; alternative: string }> = {
    "gstr-1": {
      title: "GSTR-1 (Outward Supplies)",
      reason: "Zoho Books API v3 does not expose official GSTR-1 return generation endpoints for this organization/OAuth app (HTTP 404).",
      alternative: "Use 'Tax Summary' or 'GST Summary (Outward & Inward)' in this Reports hub, or open Zoho Books > GST Filing for official GSTR-1 JSON export.",
    },
    "gstr-3b": {
      title: "GSTR-3B Summary",
      reason: "Zoho Books API v3 returned an unsupported/internal error on GSTR-3B filing endpoints for this organization.",
      alternative: "Use 'GST Summary' and 'Tax Liability' in this Reports hub (sourced directly from Zoho General Ledger Input/Output CGST, SGST, IGST accounts).",
    },
    "gstr-9": {
      title: "GSTR-9 (Annual Return)",
      reason: "Zoho Books API v3 does not expose GSTR-9 annual return endpoints.",
      alternative: "Use 'GST Summary' and 'Tax Summary' for full-financial-year GST totals.",
    },
    "detailed-general-ledger": {
      title: "Detailed General Ledger",
      reason: "Zoho Books API v3 does not expose `/reports/detailedgeneralledger` for this organization (HTTP 404).",
      alternative: "Use 'General Ledger' (account-level debits, credits & balances) or 'Journals' for entry-level accounting records.",
    },
    "account-transactions": {
      title: "Account Transactions",
      reason: "Zoho Books API v3 does not expose `/reports/accounttransactions` for this organization (HTTP 404).",
      alternative: "Use 'General Ledger', 'Journals', or 'Transaction History' to inspect movements.",
    },
  };

  if (UNAVAILABLE[reportId]) {
    const info = UNAVAILABLE[reportId];
    return {
      reportId,
      title: info.title,
      description: info.reason,
      sourceType: "unavailable",
      sourceLabel: "Unavailable via Zoho API",
      dateWindow: dw,
      fetchedAt: new Date().toISOString(),
      cached: false,
      columns: [],
      summaryCards: [],
      records: [],
      pagination: { page: 1, pageSize: 25, total: 0, totalPages: 1 },
      unavailable: true,
      unavailableReason: `${info.reason} ${info.alternative}`,
    };
  }

  // ---- A. BUSINESS OVERVIEW -----------------------------------------------
  if (reportId === "profit-and-loss") {
    const { value, cached, fetchedAt } = await cachedCall(`pnl:${qs}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/profitandloss?${qs}`)
    );
    const root = Array.isArray(value?.profit_and_loss) ? value.profit_and_loss : [];
    const flat = flattenStatementNodes(root);
    const findTotal = (re: RegExp) =>
      flat.find((r) => re.test(r.account_name))?.amount ?? 0;
    const operatingIncome = findTotal(/total operating income/i);
    const cogs = findTotal(/total cost of goods sold/i);
    const grossProfit = findTotal(/gross profit/i);
    const operatingExp = findTotal(/total operating expense/i);
    const netProfit = root[0]?.total ?? findTotal(/net profit|net income|net loss/i);

    const search = (filters.search || "").trim().toLowerCase();
    const filtered = search ? flat.filter((r) => r.account_name.toLowerCase().includes(search)) : flat;

    return {
      reportId,
      title: "Profit and Loss",
      description: "Income, Cost of Goods Sold, Operating Expenses, and Net Profit/Loss from Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      hierarchical: true,
      columns: [
        { header: "Account / Particulars", key: "account_name", format: "text" },
        { header: "Account Code", key: "account_code", format: "text" },
        { header: "Amount (₹)", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Operating Income", value: round2(operatingIncome), format: "currency", tone: "info" },
        { label: "Cost of Goods Sold", value: round2(cogs), format: "currency" },
        { label: "Gross Profit", value: round2(grossProfit), format: "currency", tone: grossProfit >= 0 ? "positive" : "negative" },
        { label: "Operating Expenses", value: round2(operatingExp), format: "currency" },
        { label: "Net Profit / Loss", value: round2(netProfit), format: "currency", tone: netProfit >= 0 ? "positive" : "negative" },
      ],
      records: filtered,
      pagination: { page: 1, pageSize: Math.max(filtered.length, 1), total: filtered.length, totalPages: 1 },
    };
  }

  if (reportId === "balance-sheet") {
    const asOf = dw.toDate;
    const { value, cached, fetchedAt } = await cachedCall(`bs:${asOf}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/balancesheet?date=${asOf}`)
    );
    const root = Array.isArray(value?.balance_sheet) ? value.balance_sheet : [];
    const flat = flattenStatementNodes(root);
    const findTotal = (re: RegExp) => flat.find((r) => re.test(r.account_name))?.amount ?? 0;
    const totalAssets = findTotal(/^total assets$/i);
    const totalLiabilities = findTotal(/^total liabilities$/i);
    const totalEquity = findTotal(/^total equities$/i);

    const search = (filters.search || "").trim().toLowerCase();
    const filtered = search ? flat.filter((r) => r.account_name.toLowerCase().includes(search)) : flat;

    return {
      reportId,
      title: "Balance Sheet",
      description: `Statement of Assets, Liabilities, and Equity as of ${asOf} from Zoho Books.`,
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      hierarchical: true,
      columns: [
        { header: "Account / Particulars", key: "account_name", format: "text" },
        { header: "Account Code", key: "account_code", format: "text" },
        { header: "Balance (₹)", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Total Assets", value: round2(totalAssets), format: "currency", tone: "info" },
        { label: "Total Liabilities", value: round2(totalLiabilities), format: "currency", tone: "warning" },
        { label: "Total Equity", value: round2(totalEquity), format: "currency", tone: "positive" },
      ],
      records: filtered,
      pagination: { page: 1, pageSize: Math.max(filtered.length, 1), total: filtered.length, totalPages: 1 },
    };
  }

  if (reportId === "cash-flow") {
    const { value, cached, fetchedAt } = await cachedCall(`cf:${qs}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/cashflow?${qs}`)
    );
    const root = Array.isArray(value?.cash_flow) ? value.cash_flow : [];
    const flat = flattenStatementNodes(root);
    const findTotal = (re: RegExp) => flat.find((r) => re.test(r.account_name))?.amount ?? 0;
    const beginningCash = findTotal(/beginning cash balance/i);
    const netChange = findTotal(/net change in cash/i);
    const endingCash = findTotal(/ending cash balance/i) || round2(beginningCash + netChange);

    const search = (filters.search || "").trim().toLowerCase();
    const filtered = search ? flat.filter((r) => r.account_name.toLowerCase().includes(search)) : flat;

    return {
      reportId,
      title: "Cash Flow Statement",
      description: "Cash inflows and outflows across Operating, Investing, and Financing activities.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      hierarchical: true,
      columns: [
        { header: "Particulars", key: "account_name", format: "text" },
        { header: "Amount (₹)", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Beginning Cash", value: round2(beginningCash), format: "currency" },
        { label: "Net Cash Change", value: round2(netChange), format: "currency", tone: netChange >= 0 ? "positive" : "negative" },
        { label: "Ending Cash Balance", value: round2(endingCash), format: "currency", tone: "info" },
      ],
      records: filtered,
      pagination: { page: 1, pageSize: Math.max(filtered.length, 1), total: filtered.length, totalPages: 1 },
    };
  }

  if (reportId === "movement-of-equity") {
    const { value, cached, fetchedAt } = await cachedCall(`moe:${qs}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/movementofequity?${qs}`)
    );
    const moe = value?.movement_of_equity;
    const nodes = Array.isArray(moe) ? moe : moe ? [moe] : [];
    const flat = flattenStatementNodes(nodes);
    const closing = moe?.values?.[0]?.total_sub_account ?? flat.find((r) => /closing/i.test(r.account_name))?.amount ?? 0;
    return {
      reportId,
      title: "Movement of Equity",
      description: "Changes in owner's equity, retained earnings, and capital reserves over the period.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      hierarchical: true,
      columns: [
        { header: "Equity Component", key: "account_name", format: "text" },
        { header: "Amount (₹)", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Closing Equity Balance", value: round2(num(closing)), format: "currency", tone: "info" },
      ],
      records: flat,
      pagination: { page: 1, pageSize: Math.max(flat.length, 1), total: flat.length, totalPages: 1 },
    };
  }

  if (reportId === "business-performance-ratios") {
    const { value, cached, fetchedAt } = await cachedCall(`ratios:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [pnl, bs] = await Promise.all([
        zohoReportGet(`/reports/profitandloss?${qs}`),
        zohoReportGet(`/reports/balancesheet?date=${dw.toDate}`),
      ]);
      const pnlFlat = flattenStatementNodes(pnl?.profit_and_loss || []);
      const bsFlat = flattenStatementNodes(bs?.balance_sheet || []);
      const find = (arr: FlatAccountRow[], re: RegExp) => arr.find((r) => re.test(r.account_name))?.amount ?? 0;

      const income = find(pnlFlat, /total operating income/i);
      const cogs = find(pnlFlat, /total cost of goods sold/i);
      const grossProfit = find(pnlFlat, /gross profit/i);
      const opExp = find(pnlFlat, /total operating expense/i);
      const netProfit = pnl?.profit_and_loss?.[0]?.total ?? find(pnlFlat, /net profit|net income/i);

      const currentAssets = find(bsFlat, /total current assets/i);
      const currentLiab = find(bsFlat, /total current liabilities/i);
      const totalAssets = find(bsFlat, /^total assets$/i);
      const totalLiab = find(bsFlat, /^total liabilities$/i);
      const totalEquity = find(bsFlat, /^total equities$/i);
      const ar = find(bsFlat, /accounts receivable/i);
      const ap = find(bsFlat, /accounts payable/i);

      const pct = (numVal: number, den: number) => (den !== 0 ? round2((numVal / den) * 100) : 0);
      const ratio = (numVal: number, den: number) => (den !== 0 ? round2(numVal / den) : 0);

      const rows = [
        { category: "Profitability", metric: "Gross Profit Margin", value: `${pct(grossProfit, income)}%`, formula: "Gross Profit / Operating Income", basis: `${round2(grossProfit)} / ${round2(income)}` },
        { category: "Profitability", metric: "Net Profit Margin", value: `${pct(netProfit, income)}%`, formula: "Net Profit / Operating Income", basis: `${round2(netProfit)} / ${round2(income)}` },
        { category: "Efficiency", metric: "COGS to Revenue Ratio", value: `${pct(cogs, income)}%`, formula: "COGS / Operating Income", basis: `${round2(cogs)} / ${round2(income)}` },
        { category: "Efficiency", metric: "Operating Expense Ratio", value: `${pct(opExp, income)}%`, formula: "Operating Expenses / Operating Income", basis: `${round2(opExp)} / ${round2(income)}` },
        { category: "Liquidity", metric: "Current Ratio", value: `${ratio(currentAssets, currentLiab)}x`, formula: "Current Assets / Current Liabilities", basis: `${round2(currentAssets)} / ${round2(currentLiab)}` },
        { category: "Leverage", metric: "Debt to Equity Ratio", value: `${ratio(totalLiab, totalEquity)}x`, formula: "Total Liabilities / Total Equity", basis: `${round2(totalLiab)} / ${round2(totalEquity)}` },
        { category: "Leverage", metric: "Debt to Assets Ratio", value: `${pct(totalLiab, totalAssets)}%`, formula: "Total Liabilities / Total Assets", basis: `${round2(totalLiab)} / ${round2(totalAssets)}` },
        { category: "Return", metric: "Return on Equity (ROE)", value: `${pct(netProfit, totalEquity)}%`, formula: "Net Profit / Total Equity", basis: `${round2(netProfit)} / ${round2(totalEquity)}` },
        { category: "Working Capital", metric: "Receivables to Revenue", value: `${pct(ar, income)}%`, formula: "Accounts Receivable / Operating Income", basis: `${round2(ar)} / ${round2(income)}` },
        { category: "Working Capital", metric: "Working Capital (₹)", value: round2(currentAssets - currentLiab), formula: "Current Assets - Current Liabilities", basis: `${round2(currentAssets)} - ${round2(currentLiab)}`, isCurrency: true },
        { category: "Working Capital", metric: "Payables Balance (₹)", value: round2(ap), formula: "Accounts Payable", basis: "Balance Sheet", isCurrency: true },
      ];
      return { rows, grossMargin: pct(grossProfit, income), netMargin: pct(netProfit, income), currentRatio: ratio(currentAssets, currentLiab), roe: pct(netProfit, totalEquity) };
    });

    const p = applyFilterSortPaginate(value.rows, filters, ["category", "metric", "formula"]);
    return {
      reportId,
      title: "Business Performance Ratios",
      description: "Key profitability, liquidity, leverage, and working capital ratios derived from Zoho P&L and Balance Sheet.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho P&L & Balance Sheet",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Zoho Books API does not expose a standalone /reports/ratios endpoint for this organization; these ratios are calculated directly from Zoho's Profit & Loss and Balance Sheet statements.",
      columns: [
        { header: "Category", key: "category", format: "text" },
        { header: "Ratio / Metric", key: "metric", format: "text" },
        { header: "Value", key: "value", format: "text", align: "right" },
        { header: "Formula", key: "formula", format: "text" },
      ],
      summaryCards: [
        { label: "Gross Profit Margin", value: `${value.grossMargin}%`, format: "text", tone: value.grossMargin >= 0 ? "positive" : "negative" },
        { label: "Net Profit Margin", value: `${value.netMargin}%`, format: "text", tone: value.netMargin >= 0 ? "positive" : "negative" },
        { label: "Current Ratio", value: `${value.currentRatio}x`, format: "text", tone: "info" },
        { label: "Return on Equity", value: `${value.roe}%`, format: "text" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- B. SALES -----------------------------------------------------------
  if (reportId === "sales-by-customer") {
    const { value, cached, fetchedAt } = await cachedCall(`sbc:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/salesbycustomer?${qs}`, "sales")
    );
    let rows = value.map((r: any) => {
      const sales = round2(num(r.sales));
      const salesWithTax = round2(num(r.sales_with_tax));
      return {
        customer_id: String(r.customer_id || ""),
        customer_name: r.customer_name || "Unknown",
        invoice_count: num(r.count),
        taxable_amount: sales,
        tax_amount: round2(salesWithTax - sales),
        total_with_tax: salesWithTax,
        branch_name: r.branch?.branch_name || "-",
      };
    });
    if (filters.customerId && filters.customerId !== "all") {
      rows = rows.filter((r) => r.customer_id === filters.customerId);
    }
    if (filters.branchId && filters.branchId !== "all") {
      rows = rows.filter((r) => matchBranch(null, r.branch_name, filters.branchId));
    }
    const p = applyFilterSortPaginate(rows, filters, ["customer_name", "branch_name"], "total_with_tax", "desc");
    const sumTaxable = round2(p.allFiltered.reduce((s, r) => s + r.taxable_amount, 0));
    const sumTax = round2(p.allFiltered.reduce((s, r) => s + r.tax_amount, 0));
    const sumTotal = round2(p.allFiltered.reduce((s, r) => s + r.total_with_tax, 0));
    const sumCount = p.allFiltered.reduce((s, r) => s + r.invoice_count, 0);

    return {
      reportId,
      title: "Sales by Customer",
      description: "Customer-wise sales revenue, tax collected, and invoice count from Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Customer Name", key: "customer_name", format: "text" },
        { header: "Branch", key: "branch_name", format: "text" },
        { header: "Invoices", key: "invoice_count", format: "number", align: "right" },
        { header: "Sales (Excl. Tax)", key: "taxable_amount", format: "currency", align: "right" },
        { header: "Tax (GST)", key: "tax_amount", format: "currency", align: "right" },
        { header: "Total Sales (Incl. Tax)", key: "total_with_tax", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Total Customers", value: p.allFiltered.length, format: "number" },
        { label: "Invoice Count", value: sumCount, format: "number" },
        { label: "Taxable Sales", value: sumTaxable, format: "currency" },
        { label: "GST Amount", value: sumTax, format: "currency" },
        { label: "Total Sales", value: sumTotal, format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "sales-by-item") {
    const { value, cached, fetchedAt } = await cachedCall(`sbi:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/salesbyitem?${qs}`, "sales")
    );
    let rows = value.map((r: any) => ({
      item_id: String(r.item_id || ""),
      item_name: r.item_name || "Unnamed Item",
      sku: r.item?.sku || "-",
      unit: r.unit || "-",
      quantity_sold: round2(num(r.quantity_sold)),
      average_price: round2(num(r.average_price)),
      amount: round2(num(r.amount)),
      branch_name: r.branch?.branch_name || "-",
    }));
    if (filters.itemId && filters.itemId !== "all") {
      rows = rows.filter((r) => r.item_id === filters.itemId);
    }
    const p = applyFilterSortPaginate(rows, filters, ["item_name", "sku", "unit"], "amount", "desc");
    const totalAmt = round2(p.allFiltered.reduce((s, r) => s + r.amount, 0));
    const totalQty = round2(p.allFiltered.reduce((s, r) => s + r.quantity_sold, 0));

    return {
      reportId,
      title: "Sales by Item",
      description: "Item-wise quantity sold, average selling price, and net sales value.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Item Name", key: "item_name", format: "text" },
        { header: "Unit", key: "unit", format: "text" },
        { header: "Qty Sold", key: "quantity_sold", format: "number", align: "right" },
        { header: "Average Price", key: "average_price", format: "currency", align: "right" },
        { header: "Sales Amount", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Items Sold", value: p.allFiltered.length, format: "number" },
        { label: "Total Quantity Sold", value: totalQty, format: "number" },
        { label: "Total Sales (Excl. Tax)", value: totalAmt, format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "sales-by-salesperson") {
    const { value, cached, fetchedAt } = await cachedCall(`sbs:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/salesbysalesperson?${qs}`, "sales")
    );
    const rows = value.map((r: any) => ({
      salesperson_name: r.salesperson_name || "Unassigned",
      invoice_count: num(r.invoice_count),
      invoice_sales: round2(num(r.invoice_sales)),
      cn_count: num(r.cn_count),
      cn_sales: round2(num(r.cn_sales)),
      total_sales: round2(num(r.total_sales)),
      total_sales_with_tax: round2(num(r.total_sales_with_tax)),
    }));
    const p = applyFilterSortPaginate(rows, filters, ["salesperson_name"], "total_sales_with_tax", "desc");
    const netTotal = round2(p.allFiltered.reduce((s, r) => s + r.total_sales_with_tax, 0));
    const netExcl = round2(p.allFiltered.reduce((s, r) => s + r.total_sales, 0));

    return {
      reportId,
      title: "Sales by Salesperson",
      description: "Invoices, credit notes, and net sales breakdown per salesperson.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Salesperson", key: "salesperson_name", format: "text" },
        { header: "Invoices", key: "invoice_count", format: "number", align: "right" },
        { header: "Invoice Sales", key: "invoice_sales", format: "currency", align: "right" },
        { header: "Credit Notes", key: "cn_count", format: "number", align: "right" },
        { header: "CN Amount", key: "cn_sales", format: "currency", align: "right" },
        { header: "Net Sales (Excl. Tax)", key: "total_sales", format: "currency", align: "right" },
        { header: "Net Sales (Incl. Tax)", key: "total_sales_with_tax", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Salespersons", value: p.allFiltered.length, format: "number" },
        { label: "Net Sales (Excl. Tax)", value: netExcl, format: "currency" },
        { label: "Net Sales (Incl. Tax)", value: netTotal, format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "invoice-details") {
    const { value, cached, fetchedAt } = await cachedCall(`invlist:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchAllZohoList(`/invoices?date_start=${dw.fromDate}&date_end=${dw.toDate}&sort_column=date&sort_order=D`, "invoices", 25)
    );
    let rows = value.map((inv: any) => {
      const total = round2(num(inv.total));
      const balance = round2(num(inv.balance));
      const status = String(inv.status || "").toLowerCase();
      const paid = status === "void" || status === "draft" ? 0 : round2(Math.max(total - balance, 0));
      return {
        invoice_id: String(inv.invoice_id),
        invoice_number: inv.invoice_number || "-",
        date: inv.date || "",
        due_date: inv.due_date || "",
        customer_id: String(inv.customer_id || ""),
        customer_name: inv.customer_name || "-",
        reference_number: inv.reference_number || inv.project_name || "-",
        branch_id: String(inv.branch_id || ""),
        branch_name: inv.branch_name || "-",
        status,
        total,
        paid_amount: paid,
        balance,
      };
    });
    if (filters.customerId && filters.customerId !== "all") {
      rows = rows.filter((r) => r.customer_id === filters.customerId);
    }
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    if (filters.branchId && filters.branchId !== "all") {
      rows = rows.filter((r) => matchBranch(r.branch_id, r.branch_name, filters.branchId));
    }

    const p = applyFilterSortPaginate(rows, filters, ["invoice_number", "customer_name", "reference_number", "branch_name"], "date", "desc");
    const valid = p.allFiltered.filter((r) => r.status !== "void" && r.status !== "draft");
    const totalAmt = round2(valid.reduce((s, r) => s + r.total, 0));
    const paidAmt = round2(valid.reduce((s, r) => s + r.paid_amount, 0));
    const balAmt = round2(valid.reduce((s, r) => s + r.balance, 0));

    return {
      reportId,
      title: "Invoice Details",
      description: "Detailed register of all Zoho Books customer invoices, payments received, and balances.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Live Invoices",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Summary totals exclude Draft and Void invoices.",
      columns: [
        { header: "Invoice #", key: "invoice_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Due Date", key: "due_date", format: "date" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Reference / Project", key: "reference_number", format: "text" },
        { header: "Branch", key: "branch_name", format: "text" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Paid Amount", key: "paid_amount", format: "currency", align: "right" },
        { header: "Balance Due", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Invoices", value: p.allFiltered.length, format: "number" },
        { label: "Total Invoiced (Valid)", value: totalAmt, format: "currency", tone: "info" },
        { label: "Amount Received", value: paidAmt, format: "currency", tone: "positive" },
        { label: "Outstanding Balance", value: balAmt, format: "currency", tone: balAmt > 0 ? "warning" : "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "credit-note-details") {
    const { value, cached, fetchedAt } = await cachedCall(`cnd:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/creditnotedetails?${qs}`, "creditnote_details", "creditnotes")
    );
    let rows = value.map((c: any) => ({
      creditnote_number: c.creditnote_number || "-",
      date: c.date || "",
      customer_id: String(c.customer_id || ""),
      customer_name: c.customer_name || "-",
      reference_number: c.reference_number || "-",
      status: String(c.status || "").toLowerCase(),
      total: round2(num(c.bcy_total ?? c.total)),
      balance: round2(num(c.bcy_balance ?? c.balance)),
    }));
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    const p = applyFilterSortPaginate(rows, filters, ["creditnote_number", "customer_name", "reference_number"], "date", "desc");
    const totalAmt = round2(p.allFiltered.filter((r) => r.status !== "void").reduce((s, r) => s + r.total, 0));
    const balAmt = round2(p.allFiltered.filter((r) => r.status !== "void").reduce((s, r) => s + r.balance, 0));

    return {
      reportId,
      title: "Credit Note Details",
      description: "Customer credit notes issued, applied credits, and remaining open credit balances.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Credit Note #", key: "creditnote_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Reference", key: "reference_number", format: "text" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Remaining Credit", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Credit Notes", value: p.allFiltered.length, format: "number" },
        { label: "Total Credit Issued", value: totalAmt, format: "currency" },
        { label: "Unapplied Credit Balance", value: balAmt, format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "estimate-details") {
    const { value, cached, fetchedAt } = await cachedCall(`est:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/estimatedetails?${qs}`, "estimate_details", "estimates")
    );
    let rows = value.map((e: any) => ({
      estimate_number: e.estimate_number || "-",
      date: e.date || "",
      expiry_date: e.expiry_date || "",
      customer_id: String(e.customer_id || ""),
      customer_name: e.customer_name || "-",
      project_name: e.project_name || e.reference_number || "-",
      status: String(e.status || "").toLowerCase(),
      total: round2(num(e.bcy_total ?? e.total)),
    }));
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    const p = applyFilterSortPaginate(rows, filters, ["estimate_number", "customer_name", "project_name"], "date", "desc");
    const totalAmt = round2(p.allFiltered.reduce((s, r) => s + r.total, 0));

    return {
      reportId,
      title: "Estimates Details",
      description: "Customer quotes and estimates created in Zoho Books (non-revenue commitments until invoiced).",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Estimate #", key: "estimate_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Expiry Date", key: "expiry_date", format: "date" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Project / Ref", key: "project_name", format: "text" },
        { header: "Amount", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Estimates", value: p.allFiltered.length, format: "number" },
        { label: "Total Quoted Value", value: totalAmt, format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "sales-order-details") {
    const { value, cached, fetchedAt } = await cachedCall(`sod:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/salesorderdetails?${qs}`, "salesorder_details", "salesorders")
    );
    let rows = value.map((s: any) => ({
      salesorder_number: s.salesorder_number || "-",
      date: s.date || "",
      shipment_date: s.shipment_date || "",
      customer_id: String(s.customer_id || ""),
      customer_name: s.customer_name || "-",
      reference_number: s.reference_number || "-",
      status: String(s.status || s.order_status || "").toLowerCase(),
      total: round2(num(s.bcy_total ?? s.total)),
    }));
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    const p = applyFilterSortPaginate(rows, filters, ["salesorder_number", "customer_name", "reference_number"], "date", "desc");
    const totalAmt = round2(p.allFiltered.reduce((s, r) => s + r.total, 0));

    return {
      reportId,
      title: "Sales Order Details",
      description: "Confirmed customer sales orders and fulfillment status in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Sales Order #", key: "salesorder_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Shipment Date", key: "shipment_date", format: "date" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Reference", key: "reference_number", format: "text" },
        { header: "Amount", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Sales Orders", value: p.allFiltered.length, format: "number" },
        { label: "Total Order Value", value: totalAmt, format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "customer-sales-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`css:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [sbc, cns, cbal] = await Promise.all([
        fetchZohoReportRows(`/reports/salesbycustomer?${qs}`, "sales"),
        fetchZohoReportRows(`/reports/creditnotedetails?${qs}`, "creditnote_details", "creditnotes"),
        fetchZohoReportRows(`/reports/customerbalances?${qs}`, "customerbalances"),
      ]);
      const cnByCust = new Map<string, number>();
      for (const c of cns) {
        if (String(c.status || "").toLowerCase() === "void") continue;
        const cid = String(c.customer_id || c.customer_name || "");
        cnByCust.set(cid, round2((cnByCust.get(cid) || 0) + num(c.bcy_total ?? c.total)));
      }
      const balByCust = new Map<string, number>();
      for (const b of cbal) {
        balByCust.set(String(b.customer_id || ""), round2(num(b.bcy_balance ?? b.invoice_balance)));
      }
      return sbc.map((r: any) => {
        const cid = String(r.customer_id || "");
        const taxable = round2(num(r.sales));
        const gross = round2(num(r.sales_with_tax));
        const credits = cnByCust.get(cid) || 0;
        return {
          customer_id: cid,
          customer_name: r.customer_name || "Unknown",
          invoice_count: num(r.count),
          taxable_sales: taxable,
          gst_amount: round2(gross - taxable),
          gross_sales: gross,
          credit_notes: credits,
          net_sales: round2(gross - credits),
          outstanding_balance: balByCust.get(cid) ?? 0,
        };
      });
    });
    let rows = value;
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    const p = applyFilterSortPaginate(rows, filters, ["customer_name"], "net_sales", "desc");
    return {
      reportId,
      title: "Customer Sales Summary",
      description: "Net customer sales combining gross invoiced sales, GST, credit notes, and current receivable balance.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Sales & Credit Notes",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Invoices", key: "invoice_count", format: "number", align: "right" },
        { header: "Taxable Sales", key: "taxable_sales", format: "currency", align: "right" },
        { header: "GST", key: "gst_amount", format: "currency", align: "right" },
        { header: "Gross Sales", key: "gross_sales", format: "currency", align: "right" },
        { header: "Credit Notes", key: "credit_notes", format: "currency", align: "right" },
        { header: "Net Sales", key: "net_sales", format: "currency", align: "right" },
        { header: "Current Balance", key: "outstanding_balance", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Active Customers", value: p.allFiltered.length, format: "number" },
        { label: "Gross Sales", value: round2(p.allFiltered.reduce((s, r) => s + r.gross_sales, 0)), format: "currency" },
        { label: "Credit Notes", value: round2(p.allFiltered.reduce((s, r) => s + r.credit_notes, 0)), format: "currency", tone: "warning" },
        { label: "Net Sales", value: round2(p.allFiltered.reduce((s, r) => s + r.net_sales, 0)), format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- C. PURCHASES -------------------------------------------------------
  if (reportId === "purchase-by-vendor") {
    const { value, cached, fetchedAt } = await cachedCall(`pbv:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [bills, vcs] = await Promise.all([
        fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "bills", 25),
        fetchZohoReportRows(`/reports/vendorcreditdetails?${qs}`, "vendor_credit_details", "vendor_credits").catch(() => []),
      ]);
      const map = new Map<string, any>();
      for (const b of bills) {
        const st = String(b.status || "").toLowerCase();
        if (st === "draft" || st === "void") continue;
        const vid = String(b.vendor_id || b.vendor_name || "unknown");
        const cur = map.get(vid) || {
          vendor_id: vid,
          vendor_name: b.vendor_name || "Unknown Vendor",
          gst_no: b.gst_no || "-",
          bill_count: 0,
          total_billed: 0,
          tds_total: 0,
          vendor_credits: 0,
          paid_amount: 0,
          outstanding_amount: 0,
        };
        const tot = num(b.total);
        const bal = num(b.balance);
        cur.bill_count += 1;
        cur.total_billed = round2(cur.total_billed + tot);
        cur.tds_total = round2(cur.tds_total + num(b.tds_total));
        cur.paid_amount = round2(cur.paid_amount + Math.max(tot - bal, 0));
        cur.outstanding_amount = round2(cur.outstanding_amount + bal);
        if (cur.gst_no === "-" && b.gst_no) cur.gst_no = b.gst_no;
        map.set(vid, cur);
      }
      for (const vc of vcs) {
        const st = String(vc.status || "").toLowerCase();
        if (st === "draft" || st === "void") continue;
        const vid = String(vc.vendor_id || vc.vendor_name || "unknown");
        const cur = map.get(vid) || {
          vendor_id: vid,
          vendor_name: vc.vendor_name || "Unknown Vendor",
          gst_no: "-",
          bill_count: 0,
          total_billed: 0,
          tds_total: 0,
          vendor_credits: 0,
          paid_amount: 0,
          outstanding_amount: 0,
        };
        cur.vendor_credits = round2(cur.vendor_credits + num(vc.bcy_total ?? vc.total));
        map.set(vid, cur);
      }
      return Array.from(map.values()).map((r) => ({
        ...r,
        net_purchases: round2(r.total_billed - r.vendor_credits),
      }));
    });

    let rows = value;
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    const p = applyFilterSortPaginate(rows, filters, ["vendor_name", "gst_no"], "net_purchases", "desc");

    return {
      reportId,
      title: "Purchase by Vendor",
      description: "Vendor-wise actual billed purchases, TDS, vendor credits, and payable balances from Zoho Books (excludes Draft, Void, and unbilled Purchase Orders).",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Bills & Vendor Credits",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Purchase Orders are treated as commitments only and are excluded from actual vendor purchase totals.",
      columns: [
        { header: "Vendor Name", key: "vendor_name", format: "text" },
        { header: "GSTIN", key: "gst_no", format: "text" },
        { header: "Bills", key: "bill_count", format: "number", align: "right" },
        { header: "Gross Billed", key: "total_billed", format: "currency", align: "right" },
        { header: "TDS Deducted", key: "tds_total", format: "currency", align: "right" },
        { header: "Vendor Credits", key: "vendor_credits", format: "currency", align: "right" },
        { header: "Net Purchases", key: "net_purchases", format: "currency", align: "right" },
        { header: "Paid", key: "paid_amount", format: "currency", align: "right" },
        { header: "Outstanding", key: "outstanding_amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Active Vendors", value: p.allFiltered.length, format: "number" },
        { label: "Total Bills", value: p.allFiltered.reduce((s, r) => s + r.bill_count, 0), format: "number" },
        { label: "Net Purchases", value: round2(p.allFiltered.reduce((s, r) => s + r.net_purchases, 0)), format: "currency", tone: "info" },
        { label: "Paid to Vendors", value: round2(p.allFiltered.reduce((s, r) => s + r.paid_amount, 0)), format: "currency", tone: "positive" },
        { label: "Payable Outstanding", value: round2(p.allFiltered.reduce((s, r) => s + r.outstanding_amount, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "purchase-by-item") {
    const { value, cached, fetchedAt } = await cachedCall(`pbi:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/purchasesbyitem?${qs}`, "purchases_by_item", "purchase")
    );
    let rows = value.map((r: any) => ({
      item_id: String(r.item_id || ""),
      item_name: r.item_name || "Unnamed Item",
      unit: r.unit || "-",
      quantity_purchased: round2(num(r.quantity_purchased)),
      average_price: round2(num(r.average_price)),
      amount: round2(num(r.amount)),
      branch_name: r.branch?.branch_name || "-",
    }));
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["item_name", "unit", "branch_name"], "amount", "desc");
    return {
      reportId,
      title: "Purchase by Item",
      description: "Item-wise quantity purchased, average purchase rate, and total purchase amount from Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Item Name", key: "item_name", format: "text" },
        { header: "Unit", key: "unit", format: "text" },
        { header: "Qty Purchased", key: "quantity_purchased", format: "number", align: "right" },
        { header: "Avg Price", key: "average_price", format: "currency", align: "right" },
        { header: "Purchase Amount", key: "amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Items Purchased", value: p.allFiltered.length, format: "number" },
        { label: "Total Qty Purchased", value: round2(p.allFiltered.reduce((s, r) => s + r.quantity_purchased, 0)), format: "number" },
        { label: "Total Purchase Value", value: round2(p.allFiltered.reduce((s, r) => s + r.amount, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "bill-details") {
    const { value, cached, fetchedAt } = await cachedCall(`bills:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}&sort_column=date&sort_order=D`, "bills", 25)
    );
    let rows = value.map((b: any) => {
      const total = round2(num(b.total));
      const balance = round2(num(b.balance));
      const status = String(b.status || "").toLowerCase();
      const paid = status === "void" || status === "draft" ? 0 : round2(Math.max(total - balance, 0));
      return {
        bill_id: String(b.bill_id),
        bill_number: b.bill_number || "-",
        date: b.date || "",
        due_date: b.due_date || "",
        vendor_id: String(b.vendor_id || ""),
        vendor_name: b.vendor_name || "-",
        gst_no: b.gst_no || "-",
        reference_number: b.reference_number || b.cf_customer_name || "-",
        branch_id: String(b.branch_id || ""),
        branch_name: b.branch_name || "-",
        tds_total: round2(num(b.tds_total)),
        total,
        paid_amount: paid,
        balance,
        status,
      };
    });
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    if (filters.branchId && filters.branchId !== "all") rows = rows.filter((r) => matchBranch(r.branch_id, r.branch_name, filters.branchId));

    const p = applyFilterSortPaginate(rows, filters, ["bill_number", "vendor_name", "reference_number", "gst_no"], "date", "desc");
    const valid = p.allFiltered.filter((r) => r.status !== "void" && r.status !== "draft");
    const totalAmt = round2(valid.reduce((s, r) => s + r.total, 0));
    const tdsAmt = round2(valid.reduce((s, r) => s + r.tds_total, 0));
    const paidAmt = round2(valid.reduce((s, r) => s + r.paid_amount, 0));
    const balAmt = round2(valid.reduce((s, r) => s + r.balance, 0));

    return {
      reportId,
      title: "Bills Details",
      description: "Vendor bills register from Zoho Books with TDS, payments made, and payable balances.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Live Bills",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Summary totals exclude Draft and Void bills.",
      columns: [
        { header: "Bill #", key: "bill_number", format: "text" },
        { header: "Bill Date", key: "date", format: "date" },
        { header: "Due Date", key: "due_date", format: "date" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "PO / Reference", key: "reference_number", format: "text" },
        { header: "TDS", key: "tds_total", format: "currency", align: "right" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Paid Amount", key: "paid_amount", format: "currency", align: "right" },
        { header: "Balance Payable", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Bills", value: p.allFiltered.length, format: "number" },
        { label: "Total Billed (Valid)", value: totalAmt, format: "currency", tone: "info" },
        { label: "TDS Deducted", value: tdsAmt, format: "currency" },
        { label: "Paid to Vendors", value: paidAmt, format: "currency", tone: "positive" },
        { label: "Outstanding Payable", value: balAmt, format: "currency", tone: balAmt > 0 ? "warning" : "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "purchase-order-details") {
    const { value, cached, fetchedAt } = await cachedCall(`zpod:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/purchaseorderdetails?${qs}`, "purchaseorder_details", "purchaseorders")
    );
    let rows = value.map((po: any) => ({
      po_number: po.purchaseorder_number || "-",
      date: po.date || "",
      delivery_date: po.delivery_date || "",
      vendor_id: String(po.vendor_id || ""),
      vendor_name: po.vendor_name || "-",
      reference_number: po.reference_number || po.project_names || "-",
      branch_name: po.branch?.branch_name || "-",
      status: String(po.order_status || po.status || "").toLowerCase(),
      total: round2(num(po.bcy_total ?? po.total)),
    }));
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    const p = applyFilterSortPaginate(rows, filters, ["po_number", "vendor_name", "reference_number"], "date", "desc");
    const committed = p.allFiltered.filter((r) => !["draft", "cancelled", "void"].includes(r.status));
    return {
      reportId,
      title: "Purchase Order Details (Zoho Books)",
      description: "Purchase orders recorded in Zoho Books. Represents vendor commitments, not actual expenses until billed.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Accounting Note: Purchase Orders represent procurement commitments, not realized expenses or payables.",
      columns: [
        { header: "PO #", key: "po_number", format: "text" },
        { header: "PO Date", key: "date", format: "date" },
        { header: "Delivery Date", key: "delivery_date", format: "date" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "Reference / Project", key: "reference_number", format: "text" },
        { header: "Committed Amount", key: "total", format: "currency", align: "right" },
        { header: "Order Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Zoho POs", value: p.allFiltered.length, format: "number" },
        { label: "Committed PO Value", value: round2(committed.reduce((s, r) => s + r.total, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "vendor-credit-details") {
    const { value, cached, fetchedAt } = await cachedCall(`vcd:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/vendorcreditdetails?${qs}`, "vendor_credit_details", "vendor_credits")
    );
    let rows = value.map((v: any) => ({
      vendor_credit_number: v.vendor_credit_number || "-",
      date: v.date || "",
      vendor_id: String(v.vendor_id || ""),
      vendor_name: v.vendor_name || "-",
      reference_number: v.reference_number || "-",
      status: String(v.status || "").toLowerCase(),
      total: round2(num(v.bcy_total ?? v.total)),
      balance: round2(num(v.bcy_balance ?? v.balance)),
    }));
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    const p = applyFilterSortPaginate(rows, filters, ["vendor_credit_number", "vendor_name", "reference_number"], "date", "desc");
    return {
      reportId,
      title: "Vendor Credit Details",
      description: "Credits received from vendors and unapplied vendor credit balances.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Vendor Credit #", key: "vendor_credit_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "Reference", key: "reference_number", format: "text" },
        { header: "Credit Total", key: "total", format: "currency", align: "right" },
        { header: "Available Balance", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Vendor Credits", value: p.allFiltered.length, format: "number" },
        { label: "Total Credit Value", value: round2(p.allFiltered.filter((r) => r.status !== "void").reduce((s, r) => s + r.total, 0)), format: "currency" },
        { label: "Unapplied Balance", value: round2(p.allFiltered.filter((r) => r.status !== "void").reduce((s, r) => s + r.balance, 0)), format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "payments-made" || reportId === "vendor-payment-details") {
    const { value, cached, fetchedAt } = await cachedCall(`vp:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/vendorpayments?${qs}`, "vendorpayments")
    );
    let rows = value.map((pm: any) => ({
      payment_number: pm.payment_number || pm.payment_id || "-",
      date: pm.date || "",
      vendor_id: String(pm.vendor_id || ""),
      vendor_name: pm.vendor_name || "-",
      bill_numbers: pm.bill_numbers || "-",
      payment_mode: pm.payment_mode || "-",
      paid_through_account_name: pm.paid_through_account_name || "-",
      reference_number: pm.reference_number || "-",
      amount: round2(num(pm.bcy_amount ?? pm.amount)),
      unused_amount: round2(num(pm.bcy_unused_amount ?? pm.unused_amount)),
      status: String(pm.paymentstatus || "paid").toLowerCase(),
    }));
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    const p = applyFilterSortPaginate(rows, filters, ["payment_number", "vendor_name", "bill_numbers", "payment_mode", "paid_through_account_name"], "date", "desc");
    return {
      reportId,
      title: reportId === "payments-made" ? "Payments Made" : "Vendor Payment Details",
      description: "Actual cash/bank payments disbursed to vendors and bill settlements in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Payment #", key: "payment_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "Bills Settled", key: "bill_numbers", format: "text" },
        { header: "Payment Mode", key: "payment_mode", format: "text" },
        { header: "Paid Through", key: "paid_through_account_name", format: "text" },
        { header: "Amount Paid", key: "amount", format: "currency", align: "right" },
        { header: "Unused", key: "unused_amount", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Payments", value: p.allFiltered.length, format: "number" },
        { label: "Total Paid Out", value: round2(p.allFiltered.reduce((s, r) => s + r.amount, 0)), format: "currency", tone: "positive" },
        { label: "Unapplied / Advance", value: round2(p.allFiltered.reduce((s, r) => s + r.unused_amount, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "purchase-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`psum:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [bills, vcs, exps, pos] = await Promise.all([
        fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "bills", 25),
        fetchZohoReportRows(`/reports/vendorcreditdetails?${qs}`, "vendor_credit_details", "vendor_credits").catch(() => []),
        fetchAllZohoList(`/expenses?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "expenses", 15).catch(() => []),
        fetchZohoReportRows(`/reports/purchaseorderdetails?${qs}`, "purchaseorder_details", "purchaseorders").catch(() => []),
      ]);
      const validBills = bills.filter((b: any) => !["draft", "void"].includes(String(b.status || "").toLowerCase()));
      const billedTotal = round2(validBills.reduce((s: number, b: any) => s + num(b.total), 0));
      const tdsTotal = round2(validBills.reduce((s: number, b: any) => s + num(b.tds_total), 0));
      const billPaid = round2(validBills.reduce((s: number, b: any) => s + Math.max(num(b.total) - num(b.balance), 0), 0));
      const billBal = round2(validBills.reduce((s: number, b: any) => s + num(b.balance), 0));

      const validVcs = vcs.filter((v: any) => !["draft", "void"].includes(String(v.status || "").toLowerCase()));
      const vcTotal = round2(validVcs.reduce((s: number, v: any) => s + num(v.bcy_total ?? v.total), 0));

      const expTotal = round2(exps.reduce((s: number, e: any) => s + num(e.bcy_total ?? e.total), 0));
      const validPos = pos.filter((p: any) => !["draft", "cancelled", "void"].includes(String(p.order_status || p.status || "").toLowerCase()));
      const poTotal = round2(validPos.reduce((s: number, p: any) => s + num(p.bcy_total ?? p.total), 0));

      const rows = [
        { category: "Vendor Bills (Actual)", count: validBills.length, amount: billedTotal, notes: "Excludes Draft & Void bills" },
        { category: "Less: Vendor Credits", count: validVcs.length, amount: -vcTotal, notes: "Reduces net purchase cost" },
        { category: "Direct Expenses", count: exps.length, amount: expTotal, notes: "Non-bill expenses recorded in Zoho Books" },
        { category: "Net Realized Purchases & Expenses", count: validBills.length + exps.length, amount: round2(billedTotal - vcTotal + expTotal), notes: "Bills - Vendor Credits + Direct Expenses" },
        { category: "TDS Deducted on Bills", count: validBills.filter((b: any) => num(b.tds_total) > 0).length, amount: tdsTotal, notes: "Tax deducted at source payable" },
        { category: "Memo: Purchase Order Commitments", count: validPos.length, amount: poTotal, notes: "NOT included in Net Realized Purchases above" },
      ];
      return { rows, netPurchases: round2(billedTotal - vcTotal + expTotal), billPaid, billBal, poTotal };
    });
    return {
      reportId,
      title: "Purchase Summary",
      description: "Accounting summary separating realized purchases (Bills + Expenses - Vendor Credits) from Purchase Order commitments.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Bills, Credits & Expenses",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Purchase Orders are displayed strictly as a separate memo row and are never added to Bills or Expenses.",
      columns: [
        { header: "Classification", key: "category", format: "text" },
        { header: "Transactions", key: "count", format: "number", align: "right" },
        { header: "Amount (₹)", key: "amount", format: "currency", align: "right" },
        { header: "Accounting Basis", key: "notes", format: "text" },
      ],
      summaryCards: [
        { label: "Net Purchases & Expenses", value: value.netPurchases, format: "currency", tone: "info" },
        { label: "Bills Paid", value: value.billPaid, format: "currency", tone: "positive" },
        { label: "Bills Payable", value: value.billBal, format: "currency", tone: "warning" },
        { label: "PO Commitments (Memo)", value: value.poTotal, format: "currency" },
      ],
      records: value.rows,
      pagination: { page: 1, pageSize: value.rows.length, total: value.rows.length, totalPages: 1 },
    };
  }

  // ---- D. RECEIVABLES -----------------------------------------------------
  if (reportId === "customer-balance-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`cbs:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [cbs, cb] = await Promise.all([
        fetchZohoReportRows(`/reports/customerbalancesummary?${qs}`, "customerbalancesummary"),
        fetchZohoReportRows(`/reports/customerbalances?${qs}`, "customerbalances").catch(() => []),
      ]);
      const creditMap = new Map<string, number>();
      for (const c of cb) creditMap.set(String(c.customer_id || ""), round2(num(c.available_credits)));
      return cbs.map((r: any) => ({
        customer_id: String(r.customer_id || ""),
        customer_name: r.customer_name || "Unknown",
        invoiced_amount: round2(num(r.invoiced_amount)),
        amount_received: round2(num(r.amount_received)),
        available_credits: creditMap.get(String(r.customer_id || "")) || 0,
        closing_balance: round2(num(r.closing_balance)),
      }));
    });
    let rows = value;
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    const p = applyFilterSortPaginate(rows, filters, ["customer_name"], "closing_balance", "desc");
    return {
      reportId,
      title: "Customer Balance Summary",
      description: "Invoiced amount, payments received, available customer credits, and closing receivable balance.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Customer Name", key: "customer_name", format: "text" },
        { header: "Invoiced Amount", key: "invoiced_amount", format: "currency", align: "right" },
        { header: "Amount Received", key: "amount_received", format: "currency", align: "right" },
        { header: "Available Credits", key: "available_credits", format: "currency", align: "right" },
        { header: "Closing Balance", key: "closing_balance", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Customers", value: p.allFiltered.length, format: "number" },
        { label: "Total Invoiced", value: round2(p.allFiltered.reduce((s, r) => s + r.invoiced_amount, 0)), format: "currency" },
        { label: "Total Received", value: round2(p.allFiltered.reduce((s, r) => s + r.amount_received, 0)), format: "currency", tone: "positive" },
        { label: "Net Receivable", value: round2(p.allFiltered.reduce((s, r) => s + r.closing_balance, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "receivable-aging-summary" || reportId === "receivable-aging-details" || reportId === "outstanding-invoices") {
    const asOf = dw.toDate;
    const { value, cached, fetchedAt } = await cachedCall(`ar_open`, CACHE_TTL_MS, bypass, async () => {
      const [unpaid, part] = await Promise.all([
        fetchAllZohoList(`/invoices?status=unpaid`, "invoices", 15),
        fetchAllZohoList(`/invoices?status=partially_paid`, "invoices", 10).catch(() => []),
      ]);
      const dedup = new Map<string, any>();
      for (const inv of [...unpaid, ...part]) {
        if (!inv?.invoice_id) continue;
        const st = String(inv.status || "").toLowerCase();
        if (st === "draft" || st === "void" || num(inv.balance) <= 0) continue;
        dedup.set(String(inv.invoice_id), inv);
      }
      return Array.from(dedup.values());
    });

    const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
    const calcAge = (dueStr: string, dateStr: string) => {
      const ref = dueStr || dateStr;
      if (!ref) return 0;
      return Math.floor((asOfMs - Date.parse(`${ref}T00:00:00Z`)) / 86400000);
    };
    const bucketName = (days: number) =>
      days <= 0 ? "Current" : days <= 15 ? "1-15 Days" : days <= 30 ? "16-30 Days" : days <= 45 ? "31-45 Days" : "> 45 Days";

    let details = value.map((inv: any) => {
      const total = round2(num(inv.total));
      const balance = round2(num(inv.balance));
      const days = calcAge(inv.due_date, inv.date);
      return {
        invoice_id: String(inv.invoice_id),
        invoice_number: inv.invoice_number || "-",
        customer_id: String(inv.customer_id || ""),
        customer_name: inv.customer_name || "-",
        date: inv.date || "",
        due_date: inv.due_date || inv.date || "",
        days_overdue: Math.max(days, 0),
        bucket: bucketName(days),
        total,
        paid_amount: round2(Math.max(total - balance, 0)),
        balance,
        status: String(inv.status || "").toLowerCase(),
      };
    });
    if (filters.customerId && filters.customerId !== "all") {
      details = details.filter((r) => r.customer_id === filters.customerId);
    }

    if (reportId === "receivable-aging-summary") {
      const byCust = new Map<string, any>();
      for (const d of details) {
        const cur = byCust.get(d.customer_id || d.customer_name) || {
          customer_id: d.customer_id,
          customer_name: d.customer_name,
          current: 0,
          days_1_15: 0,
          days_16_30: 0,
          days_31_45: 0,
          days_above_45: 0,
          total_outstanding: 0,
          invoice_count: 0,
        };
        cur.invoice_count += 1;
        cur.total_outstanding = round2(cur.total_outstanding + d.balance);
        if (d.bucket === "Current") cur.current = round2(cur.current + d.balance);
        else if (d.bucket === "1-15 Days") cur.days_1_15 = round2(cur.days_1_15 + d.balance);
        else if (d.bucket === "16-30 Days") cur.days_16_30 = round2(cur.days_16_30 + d.balance);
        else if (d.bucket === "31-45 Days") cur.days_31_45 = round2(cur.days_31_45 + d.balance);
        else cur.days_above_45 = round2(cur.days_above_45 + d.balance);
        byCust.set(d.customer_id || d.customer_name, cur);
      }
      const p = applyFilterSortPaginate(Array.from(byCust.values()), filters, ["customer_name"], "total_outstanding", "desc");
      return {
        reportId,
        title: "Receivable Aging Summary",
        description: `Customer-wise aging of open invoices by overdue buckets as of ${asOf}.`,
        sourceType: "zoho_derived",
        sourceLabel: "Calculated from Zoho Open Invoices",
        dateWindow: dw,
        fetchedAt,
        cached,
        columns: [
          { header: "Customer Name", key: "customer_name", format: "text" },
          { header: "Invoices", key: "invoice_count", format: "number", align: "right" },
          { header: "Current", key: "current", format: "currency", align: "right" },
          { header: "1–15 Days", key: "days_1_15", format: "currency", align: "right" },
          { header: "16–30 Days", key: "days_16_30", format: "currency", align: "right" },
          { header: "31–45 Days", key: "days_31_45", format: "currency", align: "right" },
          { header: "> 45 Days", key: "days_above_45", format: "currency", align: "right" },
          { header: "Total Outstanding", key: "total_outstanding", format: "currency", align: "right" },
        ],
        summaryCards: [
          { label: "Total Outstanding AR", value: round2(p.allFiltered.reduce((s, r) => s + r.total_outstanding, 0)), format: "currency", tone: "warning" },
          { label: "Current (Not Due)", value: round2(p.allFiltered.reduce((s, r) => s + r.current, 0)), format: "currency", tone: "positive" },
          { label: "> 45 Days Overdue", value: round2(p.allFiltered.reduce((s, r) => s + r.days_above_45, 0)), format: "currency", tone: "negative" },
        ],
        records: p.records,
        pagination: p.pagination,
      };
    }

    const isOutstanding = reportId === "outstanding-invoices";
    const p = applyFilterSortPaginate(details, filters, ["invoice_number", "customer_name", "bucket"], isOutstanding ? "balance" : "days_overdue", "desc");
    return {
      reportId,
      title: isOutstanding ? "Outstanding Invoices" : "Receivable Aging Details",
      description: isOutstanding
        ? "All unpaid, overdue, and partially paid Zoho Books customer invoices."
        : `Invoice-level overdue aging analysis as of ${asOf}.`,
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Open Invoices",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Invoice #", key: "invoice_number", format: "text" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Invoice Date", key: "date", format: "date" },
        { header: "Due Date", key: "due_date", format: "date" },
        { header: "Overdue (Days)", key: "days_overdue", format: "number", align: "right" },
        { header: "Aging Bucket", key: "bucket", format: "text" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Paid", key: "paid_amount", format: "currency", align: "right" },
        { header: "Balance Due", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Open Invoices", value: p.allFiltered.length, format: "number" },
        { label: "Total Invoice Value", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency" },
        { label: "Total Balance Due", value: round2(p.allFiltered.reduce((s, r) => s + r.balance, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "customer-payment-details") {
    const { value, cached, fetchedAt } = await cachedCall(`cp:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/customerpayments?${qs}`, "customer_payments", "customerpayments")
    );
    let rows = value.map((cp: any) => ({
      payment_number: cp.payment_number || cp.payment_id || "-",
      date: cp.date || "",
      customer_id: String(cp.customer_id || ""),
      customer_name: cp.customer_name || "-",
      invoice_numbers: cp.invoice_numbers || cp.invoice_number || "-",
      payment_mode: cp.payment_mode || "-",
      account_name: cp.account_name || "-",
      amount: round2(num(cp.bcy_amount ?? cp.amount)),
      unused_amount: round2(num(cp.bcy_unused_amount ?? cp.unused_amount)),
    }));
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r) => r.customer_id === filters.customerId);
    const p = applyFilterSortPaginate(rows, filters, ["payment_number", "customer_name", "invoice_numbers", "payment_mode", "account_name"], "date", "desc");
    return {
      reportId,
      title: "Customer Payment Details",
      description: "Payments received from customers, invoice allocations, and unused advances.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Payment #", key: "payment_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Customer", key: "customer_name", format: "text" },
        { header: "Invoices Applied", key: "invoice_numbers", format: "text" },
        { header: "Mode", key: "payment_mode", format: "text" },
        { header: "Deposit Account", key: "account_name", format: "text" },
        { header: "Amount Received", key: "amount", format: "currency", align: "right" },
        { header: "Unused", key: "unused_amount", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Total Receipts", value: p.allFiltered.length, format: "number" },
        { label: "Total Amount Received", value: round2(p.allFiltered.reduce((s, r) => s + r.amount, 0)), format: "currency", tone: "positive" },
        { label: "Unused Retainers / Advances", value: round2(p.allFiltered.reduce((s, r) => s + r.unused_amount, 0)), format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- E. PAYABLES --------------------------------------------------------
  if (reportId === "vendor-balance-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`vbs:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [vbs, vb] = await Promise.all([
        fetchZohoReportRows(`/reports/vendorbalancesummary?${qs}`, "vendorbalancesummary", "vendorbalancesummary"),
        fetchZohoReportRows(`/reports/vendorbalances?${qs}`, "vendorbalances").catch(() => []),
      ]);
      const excessMap = new Map<string, number>();
      for (const v of vb) excessMap.set(String(v.vendor_id || ""), round2(num(v.excess_payment)));
      return vbs.map((r: any) => ({
        vendor_id: String(r.vendor_id || ""),
        vendor_name: r.vendor_name || "Unknown",
        billed_amount: round2(num(r.billed_amount)),
        amount_paid: round2(num(r.amount_paid)),
        excess_payment: excessMap.get(String(r.vendor_id || "")) || 0,
        closing_balance: round2(num(r.closing_balance)),
      }));
    });
    let rows = value;
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    const p = applyFilterSortPaginate(rows, filters, ["vendor_name"], "closing_balance", "desc");
    return {
      reportId,
      title: "Vendor Balance Summary",
      description: "Vendor-wise billed amount, payments made, excess advance payments, and closing payable balance.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Vendor Name", key: "vendor_name", format: "text" },
        { header: "Billed Amount", key: "billed_amount", format: "currency", align: "right" },
        { header: "Amount Paid", key: "amount_paid", format: "currency", align: "right" },
        { header: "Excess Payment", key: "excess_payment", format: "currency", align: "right" },
        { header: "Closing Payable", key: "closing_balance", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Vendors", value: p.allFiltered.length, format: "number" },
        { label: "Total Billed", value: round2(p.allFiltered.reduce((s, r) => s + r.billed_amount, 0)), format: "currency" },
        { label: "Total Paid", value: round2(p.allFiltered.reduce((s, r) => s + r.amount_paid, 0)), format: "currency", tone: "positive" },
        { label: "Closing Payable", value: round2(p.allFiltered.reduce((s, r) => s + r.closing_balance, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "payable-aging-summary" || reportId === "payable-aging-details" || reportId === "outstanding-bills") {
    const asOf = dw.toDate;
    const { value, cached, fetchedAt } = await cachedCall(`ap_open`, CACHE_TTL_MS, bypass, async () => {
      const [openB, overdueB, partB] = await Promise.all([
        fetchAllZohoList(`/bills?filter_by=Status.Open`, "bills", 15),
        fetchAllZohoList(`/bills?filter_by=Status.Overdue`, "bills", 15).catch(() => []),
        fetchAllZohoList(`/bills?filter_by=Status.PartiallyPaid`, "bills", 10).catch(() => []),
      ]);
      const dedup = new Map<string, any>();
      for (const b of [...openB, ...overdueB, ...partB]) {
        if (!b?.bill_id) continue;
        const st = String(b.status || "").toLowerCase();
        if (st === "draft" || st === "void" || num(b.balance) <= 0) continue;
        dedup.set(String(b.bill_id), b);
      }
      return Array.from(dedup.values());
    });

    const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
    const calcAge = (dueStr: string, dateStr: string) => {
      const ref = dueStr || dateStr;
      if (!ref) return 0;
      return Math.floor((asOfMs - Date.parse(`${ref}T00:00:00Z`)) / 86400000);
    };
    const bucketName = (days: number) =>
      days <= 0 ? "Current" : days <= 15 ? "1-15 Days" : days <= 30 ? "16-30 Days" : days <= 45 ? "31-45 Days" : "> 45 Days";

    let details = value.map((b: any) => {
      const total = round2(num(b.total));
      const balance = round2(num(b.balance));
      const days = calcAge(b.due_date, b.date);
      return {
        bill_id: String(b.bill_id),
        bill_number: b.bill_number || "-",
        vendor_id: String(b.vendor_id || ""),
        vendor_name: b.vendor_name || "-",
        date: b.date || "",
        due_date: b.due_date || b.date || "",
        days_overdue: Math.max(days, 0),
        bucket: bucketName(days),
        total,
        paid_amount: round2(Math.max(total - balance, 0)),
        balance,
        status: String(b.status || "").toLowerCase(),
      };
    });
    if (filters.vendorId && filters.vendorId !== "all") {
      details = details.filter((r) => r.vendor_id === filters.vendorId);
    }

    if (reportId === "payable-aging-summary") {
      const byVendor = new Map<string, any>();
      for (const d of details) {
        const key = d.vendor_id || d.vendor_name;
        const cur = byVendor.get(key) || {
          vendor_id: d.vendor_id,
          vendor_name: d.vendor_name,
          bill_count: 0,
          current: 0,
          days_1_15: 0,
          days_16_30: 0,
          days_31_45: 0,
          days_above_45: 0,
          total_payable: 0,
        };
        cur.bill_count += 1;
        cur.total_payable = round2(cur.total_payable + d.balance);
        if (d.bucket === "Current") cur.current = round2(cur.current + d.balance);
        else if (d.bucket === "1-15 Days") cur.days_1_15 = round2(cur.days_1_15 + d.balance);
        else if (d.bucket === "16-30 Days") cur.days_16_30 = round2(cur.days_16_30 + d.balance);
        else if (d.bucket === "31-45 Days") cur.days_31_45 = round2(cur.days_31_45 + d.balance);
        else cur.days_above_45 = round2(cur.days_above_45 + d.balance);
        byVendor.set(key, cur);
      }
      const p = applyFilterSortPaginate(Array.from(byVendor.values()), filters, ["vendor_name"], "total_payable", "desc");
      return {
        reportId,
        title: "Payable Aging Summary",
        description: `Vendor-wise aging of open bills by overdue buckets as of ${asOf}.`,
        sourceType: "zoho_derived",
        sourceLabel: "Calculated from Zoho Open Bills",
        dateWindow: dw,
        fetchedAt,
        cached,
        columns: [
          { header: "Vendor Name", key: "vendor_name", format: "text" },
          { header: "Open Bills", key: "bill_count", format: "number", align: "right" },
          { header: "Current", key: "current", format: "currency", align: "right" },
          { header: "1–15 Days", key: "days_1_15", format: "currency", align: "right" },
          { header: "16–30 Days", key: "days_16_30", format: "currency", align: "right" },
          { header: "31–45 Days", key: "days_31_45", format: "currency", align: "right" },
          { header: "> 45 Days", key: "days_above_45", format: "currency", align: "right" },
          { header: "Total Payable", key: "total_payable", format: "currency", align: "right" },
        ],
        summaryCards: [
          { label: "Total Payable AP", value: round2(p.allFiltered.reduce((s, r) => s + r.total_payable, 0)), format: "currency", tone: "warning" },
          { label: "Current (Not Due)", value: round2(p.allFiltered.reduce((s, r) => s + r.current, 0)), format: "currency", tone: "positive" },
          { label: "> 45 Days Overdue", value: round2(p.allFiltered.reduce((s, r) => s + r.days_above_45, 0)), format: "currency", tone: "negative" },
        ],
        records: p.records,
        pagination: p.pagination,
      };
    }

    const isOut = reportId === "outstanding-bills";
    const p = applyFilterSortPaginate(details, filters, ["bill_number", "vendor_name", "bucket"], isOut ? "balance" : "days_overdue", "desc");
    return {
      reportId,
      title: isOut ? "Outstanding Bills" : "Payable Aging Details",
      description: isOut
        ? "All unpaid, overdue, and partially paid vendor bills in Zoho Books."
        : `Bill-level overdue payable aging analysis as of ${asOf}.`,
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Open Bills",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Bill #", key: "bill_number", format: "text" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "Bill Date", key: "date", format: "date" },
        { header: "Due Date", key: "due_date", format: "date" },
        { header: "Overdue (Days)", key: "days_overdue", format: "number", align: "right" },
        { header: "Aging Bucket", key: "bucket", format: "text" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Paid", key: "paid_amount", format: "currency", align: "right" },
        { header: "Balance Payable", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Open Bills", value: p.allFiltered.length, format: "number" },
        { label: "Total Bill Value", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency" },
        { label: "Total Balance Payable", value: round2(p.allFiltered.reduce((s, r) => s + r.balance, 0)), format: "currency", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- F. GST & TAX REPORTS (INDIA) ---------------------------------------
  if (reportId === "tax-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`taxsum:${qs}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/taxsummary?${qs}`)
    );
    let rows = (Array.isArray(value?.tax) ? value.tax : []).map((t: any) => {
      const name = String(t.tax_name || "");
      const gstType = /cgst/i.test(name) ? "CGST" : /sgst/i.test(name) ? "SGST" : /igst/i.test(name) ? "IGST" : /cess/i.test(name) ? "CESS" : "Other";
      return {
        tax_name: name,
        gst_type: gstType,
        tax_percentage: num(t.tax_percentage),
        transaction_amount: round2(num(t.transaction_amount)),
        tax_amount: round2(num(t.tax_amount)),
        status: String(t.status || "Active").toLowerCase(),
      };
    });
    if (filters.gstType && filters.gstType !== "all") {
      rows = rows.filter((r: any) => r.gst_type.toLowerCase() === filters.gstType!.toLowerCase());
    }
    const p = applyFilterSortPaginate(rows, filters, ["tax_name", "gst_type"], "tax_percentage", "desc");
    return {
      reportId,
      title: "Tax Summary",
      description: "Tax-rate-wise net taxable value and GST amounts across CGST, SGST, and IGST from Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Positive tax amounts represent net Output Tax payable; negative amounts indicate Input Tax Credit exceeding Output Tax for that slab.",
      columns: [
        { header: "Tax Name", key: "tax_name", format: "text" },
        { header: "GST Component", key: "gst_type", format: "text" },
        { header: "Rate %", key: "tax_percentage", format: "percentage", align: "right" },
        { header: "Net Taxable Amount", key: "transaction_amount", format: "currency", align: "right" },
        { header: "Net Tax Amount", key: "tax_amount", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Tax Slabs", value: p.allFiltered.length, format: "number" },
        { label: "Net Tax Position", value: round2(p.allFiltered.reduce((s: number, r: any) => s + r.tax_amount, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "gst-summary" || reportId === "tax-liability" || reportId === "itc-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`gst_gl:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const glRes = await zohoReportGet(`/reports/generalledger?${qs}`);
      const gl: any[] = Array.isArray(glRes?.generalledger) ? glRes.generalledger : [];
      const pick = (exactName: string) => gl.find((a) => String(a.name || "").toLowerCase() === exactName.toLowerCase());

      const inCgst = pick("Input CGST");
      const inSgst = pick("Input SGST");
      const inIgst = pick("Input IGST");
      const inCess = pick("Input CESS");
      const outCgst = pick("Output CGST");
      const outSgst = pick("Output SGST");
      const outIgst = pick("Output IGST");
      const outCess = pick("Output CESS");
      const tdsPayable = pick("TDS Payable");
      const tdsReceivable = pick("TDS Receivable");
      const advanceTax = pick("Advance Tax");

      const netAmt = (row: any, isInput: boolean) => {
        if (!row) return 0;
        return isInput ? round2(num(row.debit_total) - num(row.credit_total)) : round2(num(row.credit_total) - num(row.debit_total));
      };

      const components = [
        { component: "CGST", input_itc: netAmt(inCgst, true), output_tax: netAmt(outCgst, false) },
        { component: "SGST", input_itc: netAmt(inSgst, true), output_tax: netAmt(outSgst, false) },
        { component: "IGST", input_itc: netAmt(inIgst, true), output_tax: netAmt(outIgst, false) },
        { component: "CESS", input_itc: netAmt(inCess, true), output_tax: netAmt(outCess, false) },
      ].map((c) => ({
        ...c,
        net_payable: round2(c.output_tax - c.input_itc),
        position: c.output_tax - c.input_itc > 0 ? "Tax Payable" : c.output_tax - c.input_itc < 0 ? "ITC Credit Available" : "Balanced",
      }));

      const totalItc = round2(components.reduce((s, c) => s + c.input_itc, 0));
      const totalOutput = round2(components.reduce((s, c) => s + c.output_tax, 0));
      const netGst = round2(totalOutput - totalItc);

      const allTaxAccounts = gl
        .filter((a) => /gst|tax|tds|cess|input|output/i.test(String(a.name || "")))
        .map((a) => ({
          account_name: a.name,
          debit_total: round2(num(a.debit_total)),
          credit_total: round2(num(a.credit_total)),
          balance: round2(num(a.balance)),
        }));

      return {
        components,
        allTaxAccounts,
        totalItc,
        totalOutput,
        netGst,
        tdsPayable: netAmt(tdsPayable, false),
        tdsReceivable: netAmt(tdsReceivable, true),
        advanceTax: netAmt(advanceTax, true),
      };
    });

    if (reportId === "gst-summary") {
      let rows = value.components;
      if (filters.gstType && filters.gstType !== "all") {
        rows = rows.filter((r: any) => r.component.toLowerCase() === filters.gstType!.toLowerCase());
      }
      return {
        reportId,
        title: "GST Summary (India)",
        description: "Output GST vs Input Tax Credit (ITC) separated into CGST, SGST, IGST, and CESS from Zoho Books General Ledger.",
        sourceType: "zoho_derived",
        sourceLabel: "Zoho General Ledger Tax Accounts",
        dateWindow: dw,
        fetchedAt,
        cached,
        columns: [
          { header: "GST Component", key: "component", format: "text" },
          { header: "Output Tax (Sales)", key: "output_tax", format: "currency", align: "right" },
          { header: "Input Tax Credit (Purchases)", key: "input_itc", format: "currency", align: "right" },
          { header: "Net Liability / (ITC Credit)", key: "net_payable", format: "currency", align: "right" },
          { header: "Position", key: "position", format: "text" },
        ],
        summaryCards: [
          { label: "Total Output GST", value: value.totalOutput, format: "currency", tone: "info" },
          { label: "Total Input Tax Credit", value: value.totalItc, format: "currency", tone: "positive" },
          {
            label: value.netGst >= 0 ? "Net GST Payable" : "Net Excess ITC",
            value: Math.abs(value.netGst),
            format: "currency",
            tone: value.netGst >= 0 ? "warning" : "positive",
          },
        ],
        records: rows,
        pagination: { page: 1, pageSize: rows.length || 1, total: rows.length, totalPages: 1 },
      };
    }

    if (reportId === "itc-summary") {
      const itcRows = value.allTaxAccounts.filter((a: any) => /input/i.test(a.account_name));
      return {
        reportId,
        title: "Input Tax Credit (ITC) Summary",
        description: "Eligible Input CGST, SGST, IGST, and CESS ledger credits recorded from vendor bills and expenses.",
        sourceType: "zoho_derived",
        sourceLabel: "Zoho General Ledger Input Tax Accounts",
        dateWindow: dw,
        fetchedAt,
        cached,
        columns: [
          { header: "Input Tax Ledger", key: "account_name", format: "text" },
          { header: "ITC Availed (Debit)", key: "debit_total", format: "currency", align: "right" },
          { header: "ITC Reversed / Credit Notes", key: "credit_total", format: "currency", align: "right" },
          { header: "Net ITC Balance", key: "balance", format: "currency", align: "right" },
        ],
        summaryCards: [
          { label: "Total Net Input Tax Credit", value: value.totalItc, format: "currency", tone: "positive" },
          { label: "Input CGST", value: value.components[0]?.input_itc ?? 0, format: "currency" },
          { label: "Input SGST", value: value.components[1]?.input_itc ?? 0, format: "currency" },
          { label: "Input IGST", value: value.components[2]?.input_itc ?? 0, format: "currency" },
        ],
        records: itcRows,
        pagination: { page: 1, pageSize: itcRows.length || 1, total: itcRows.length, totalPages: 1 },
      };
    }

    // tax-liability
    const p = applyFilterSortPaginate(value.allTaxAccounts, filters, ["account_name"], "balance", "desc");
    return {
      reportId,
      title: "Tax Liability Report",
      description: "Complete GST, TDS, and Advance Tax ledger positions from Zoho Books.",
      sourceType: "zoho_derived",
      sourceLabel: "Zoho General Ledger Tax Accounts",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Tax Account", key: "account_name", format: "text" },
        { header: "Debit Total", key: "debit_total", format: "currency", align: "right" },
        { header: "Credit Total", key: "credit_total", format: "currency", align: "right" },
        { header: "Period Net Balance", key: "balance", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Output GST", value: value.totalOutput, format: "currency", tone: "info" },
        { label: "Input Tax Credit", value: value.totalItc, format: "currency", tone: "positive" },
        { label: "TDS Payable", value: value.tdsPayable, format: "currency", tone: "warning" },
        { label: "Advance Tax Paid", value: value.advanceTax, format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "tds-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`tds:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [bills, glRes] = await Promise.all([
        fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "bills", 25),
        zohoReportGet(`/reports/generalledger?${qs}`).catch(() => ({ generalledger: [] })),
      ]);
      const tdsRows = bills
        .filter((b: any) => num(b.tds_total) > 0 && !["draft", "void"].includes(String(b.status || "").toLowerCase()))
        .map((b: any) => {
          const gstNo = String(b.gst_no || "").trim();
          const pan = gstNo.length === 15 ? gstNo.slice(2, 12) : "-";
          return {
            bill_number: b.bill_number || "-",
            date: b.date || "",
            vendor_id: String(b.vendor_id || ""),
            vendor_name: b.vendor_name || "-",
            gst_no: gstNo || "-",
            vendor_pan: pan,
            net_bill_payable: round2(num(b.total)),
            tds_amount: round2(num(b.tds_total)),
            gross_before_tds: round2(num(b.total) + num(b.tds_total)),
            status: String(b.status || "").toLowerCase(),
          };
        });
      const gl: any[] = Array.isArray(glRes?.generalledger) ? glRes.generalledger : [];
      const tdsPayableGl = gl.find((a) => String(a.name || "").toLowerCase() === "tds payable");
      return { tdsRows, ledgerTdsPayable: round2(num(tdsPayableGl?.balance)) };
    });
    let rows = value.tdsRows;
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r: any) => r.vendor_id === filters.vendorId);
    const p = applyFilterSortPaginate(rows, filters, ["bill_number", "vendor_name", "gst_no", "vendor_pan"], "date", "desc");
    const billTdsSum = round2(p.allFiltered.reduce((s: number, r: any) => s + r.tds_amount, 0));

    return {
      reportId,
      title: "TDS Report (Vendor Bills)",
      description: "Tax Deducted at Source (TDS) on Zoho Books vendor bills and TDS Payable ledger balance.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Bills & General Ledger",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: "Vendor PAN is automatically derived from the vendor's 15-digit GSTIN where available. Use Zoho Books TDS Reports for Form 26Q section codes on non-GST vendors.",
      columns: [
        { header: "Bill #", key: "bill_number", format: "text" },
        { header: "Bill Date", key: "date", format: "date" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "GSTIN", key: "gst_no", format: "text" },
        { header: "PAN (from GSTIN)", key: "vendor_pan", format: "text" },
        { header: "Gross Before TDS", key: "gross_before_tds", format: "currency", align: "right" },
        { header: "TDS Deducted", key: "tds_amount", format: "currency", align: "right" },
        { header: "Net Bill Total", key: "net_bill_payable", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Bills with TDS", value: p.allFiltered.length, format: "number" },
        { label: "TDS Deducted on Bills", value: billTdsSum, format: "currency", tone: "warning" },
        { label: "GL TDS Payable (Period)", value: value.ledgerTdsPayable, format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- G. INVENTORY -------------------------------------------------------
  if (reportId === "inventory-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`invsum`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/inventorysummary`, "inventory", "item_details")
    );
    let rows = value.map((i: any) => ({
      item_id: String(i.item_id || ""),
      item_name: i.item_name || "-",
      category_name: i.category_name || "Others",
      unit: i.unit || i.item?.unit || "-",
      quantity_purchased: round2(num(i.quantity_purchased)),
      quantity_sold: round2(num(i.quantity_sold)),
      quantity_ordered: round2(num(i.quantity_ordered)),
      quantity_available: round2(num(i.quantity_available)),
      status: String(i.status || "active").toLowerCase(),
    }));
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["item_name", "category_name", "unit"], "quantity_available", "desc");
    return {
      reportId,
      title: "Inventory Summary",
      description: "Stock on hand, quantities purchased, sold, and ordered per inventory item in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Item Name", key: "item_name", format: "text" },
        { header: "Category", key: "category_name", format: "text" },
        { header: "Unit", key: "unit", format: "text" },
        { header: "Purchased", key: "quantity_purchased", format: "number", align: "right" },
        { header: "Sold", key: "quantity_sold", format: "number", align: "right" },
        { header: "On Order", key: "quantity_ordered", format: "number", align: "right" },
        { header: "Available Stock", key: "quantity_available", format: "number", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Tracked Items", value: p.allFiltered.length, format: "number" },
        { label: "Total Units Available", value: round2(p.allFiltered.reduce((s, r) => s + r.quantity_available, 0)), format: "number", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "inventory-valuation") {
    const { value, cached, fetchedAt } = await cachedCall(`invval:${dw.toDate}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/inventoryvaluation?date=${dw.toDate}`, "inventory_valuation", "inventory_valuation")
    );
    let rows = value.map((i: any) => ({
      item_id: String(i.item_id || ""),
      item_name: i.item_name || "-",
      sku: i.sku || i.item?.sku || "-",
      unit: i.item_unit || "-",
      quantity_available: round2(num(i.quantity_available)),
      asset_value: round2(num(i.asset_value)),
    }));
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["item_name", "sku"], "asset_value", "desc");
    return {
      reportId,
      title: "Inventory Valuation",
      description: `Stock quantity on hand and FIFO asset valuation as of ${dw.toDate}.`,
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Item Name", key: "item_name", format: "text" },
        { header: "SKU", key: "sku", format: "text" },
        { header: "Unit", key: "unit", format: "text" },
        { header: "Stock On Hand", key: "quantity_available", format: "number", align: "right" },
        { header: "Asset Value (₹)", key: "asset_value", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Valued Items", value: p.allFiltered.length, format: "number" },
        { label: "Total Inventory Value", value: round2(p.allFiltered.reduce((s, r) => s + r.asset_value, 0)), format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "stock-movement") {
    const { value, cached, fetchedAt } = await cachedCall(`smov:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/stockmovement?${qs}`, "stock_movement", "transactions")
    );
    let rows = value.map((t: any) => ({
      date: t.date || t.transaction_date || "",
      item_id: String(t.item_id || t.item?.item_id || ""),
      item_name: t.item_name || t.item?.name || "-",
      transaction_type: t.transaction_type || "-",
      transaction_number: t.transaction_number || "-",
      contact_name: t.contact_name || "-",
      quantity_in: round2(num(t.quantity_in)),
      quantity_out: round2(num(t.quantity_out)),
      balance: round2(num(t.quantity_available ?? t.balance)),
    }));
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["item_name", "transaction_number", "contact_name", "transaction_type"], "date", "desc");
    return {
      reportId,
      title: "Stock Movement",
      description: "Inward and outward inventory movements by bill, invoice, and adjustment.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Date", key: "date", format: "date" },
        { header: "Item Name", key: "item_name", format: "text" },
        { header: "Type", key: "transaction_type", format: "text" },
        { header: "Transaction #", key: "transaction_number", format: "text" },
        { header: "Party", key: "contact_name", format: "text" },
        { header: "Qty In", key: "quantity_in", format: "number", align: "right" },
        { header: "Qty Out", key: "quantity_out", format: "number", align: "right" },
      ],
      summaryCards: [
        { label: "Movement Entries", value: p.allFiltered.length, format: "number" },
        { label: "Total Qty In", value: round2(p.allFiltered.reduce((s, r) => s + r.quantity_in, 0)), format: "number", tone: "positive" },
        { label: "Total Qty Out", value: round2(p.allFiltered.reduce((s, r) => s + r.quantity_out, 0)), format: "number", tone: "warning" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "item-stock-details") {
    const { value, cached, fetchedAt } = await cachedCall(`isd:${dw.toDate}`, CACHE_TTL_MS, bypass, async () => {
      const [items, sumRows, valRows] = await Promise.all([
        fetchAllZohoList(`/items`, "items", 10),
        fetchZohoReportRows(`/reports/inventorysummary`, "inventory", "item_details").catch(() => []),
        fetchZohoReportRows(`/reports/inventoryvaluation?date=${dw.toDate}`, "inventory_valuation", "inventory_valuation").catch(() => []),
      ]);
      const sumMap = new Map<string, any>();
      for (const s of sumRows) sumMap.set(String(s.item_id), s);
      const valMap = new Map<string, any>();
      for (const v of valRows) valMap.set(String(v.item_id), v);

      return items.map((i: any) => {
        const id = String(i.item_id);
        const s = sumMap.get(id);
        const v = valMap.get(id);
        return {
          item_id: id,
          name: i.name || "-",
          sku: i.sku || "-",
          hsn_or_sac: i.hsn_or_sac || "-",
          unit: i.unit || "-",
          selling_rate: round2(num(i.rate)),
          purchase_rate: round2(num(i.purchase_rate)),
          stock_on_hand: round2(num(s?.quantity_available ?? i.stock_on_hand)),
          asset_value: round2(num(v?.asset_value)),
          status: String(i.status || "active").toLowerCase(),
        };
      });
    });
    let rows = value;
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["name", "sku", "hsn_or_sac"], "asset_value", "desc");
    return {
      reportId,
      title: "Item-wise Stock Details",
      description: "Complete Zoho item master combined with current stock on hand, HSN/SAC, rates, and inventory valuation.",
      sourceType: "zoho_derived",
      sourceLabel: "Zoho Items + Inventory Summary & Valuation",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Item Name", key: "name", format: "text" },
        { header: "HSN / SAC", key: "hsn_or_sac", format: "text" },
        { header: "Unit", key: "unit", format: "text" },
        { header: "Purchase Rate", key: "purchase_rate", format: "currency", align: "right" },
        { header: "Selling Rate", key: "selling_rate", format: "currency", align: "right" },
        { header: "Stock On Hand", key: "stock_on_hand", format: "number", align: "right" },
        { header: "Asset Value", key: "asset_value", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Items", value: p.allFiltered.length, format: "number" },
        { label: "Total Stock Value", value: round2(p.allFiltered.reduce((s, r) => s + r.asset_value, 0)), format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "fifo-cost-lot-tracking") {
    const { value, cached, fetchedAt } = await cachedCall(`fifo:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/fifocostlottracking?${qs}`, "fifo_cost_lot_tracking")
    );
    let rows = value.map((f: any) => ({
      lot_number: f.lot_number || "-",
      date: f.date || "",
      transaction_number: f.transaction_number || "-",
      transaction_type: f.transaction_type || "-",
      contact_name: f.contact_name || "-",
      item_id: String(f.item_id || ""),
      item_name: f.item_name || "-",
      quantity_in: round2(num(f.quantity_in)),
      quantity_on_hand: round2(num(f.quantity_on_hand)),
      cost_price_per_unit: round2(num(f.cost_price_per_unit)),
      total: round2(num(f.total)),
      age: num(f.age),
    }));
    if (filters.itemId && filters.itemId !== "all") rows = rows.filter((r) => r.item_id === filters.itemId);
    const p = applyFilterSortPaginate(rows, filters, ["lot_number", "item_name", "contact_name", "transaction_number"], "date", "desc");
    return {
      reportId,
      title: "FIFO Cost Lot Tracking",
      description: "First-In-First-Out purchase cost lots, remaining quantities on hand, and inventory age.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Lot #", key: "lot_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Bill / Txn #", key: "transaction_number", format: "text" },
        { header: "Vendor", key: "contact_name", format: "text" },
        { header: "Item", key: "item_name", format: "text" },
        { header: "Qty In", key: "quantity_in", format: "number", align: "right" },
        { header: "On Hand", key: "quantity_on_hand", format: "number", align: "right" },
        { header: "Unit Cost", key: "cost_price_per_unit", format: "currency", align: "right" },
        { header: "Lot Value", key: "total", format: "currency", align: "right" },
        { header: "Age (Days)", key: "age", format: "number", align: "right" },
      ],
      summaryCards: [
        { label: "Cost Lots", value: p.allFiltered.length, format: "number" },
        { label: "Total Lot Value", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- H. ACCOUNTANT REPORTS ----------------------------------------------
  if (reportId === "general-ledger") {
    const { value, cached, fetchedAt } = await cachedCall(`gl:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/generalledger?${qs}`, "generalledger")
    );
    const rows = value.map((a: any) => ({
      account_id: String(a.account_id || ""),
      name: a.name || "-",
      account_code: a.account_code || "-",
      debit_total: round2(num(a.debit_total)),
      credit_total: round2(num(a.credit_total)),
      balance: round2(num(a.balance)),
      normal_side: a.is_debit ? "Debit" : "Credit",
    }));
    const p = applyFilterSortPaginate(rows, filters, ["name", "account_code"], "name", "asc");
    return {
      reportId,
      title: "General Ledger",
      description: "Account-wise debit totals, credit totals, and net period balances from Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Account Name", key: "name", format: "text" },
        { header: "Code", key: "account_code", format: "text" },
        { header: "Type", key: "normal_side", format: "text" },
        { header: "Debit Total", key: "debit_total", format: "currency", align: "right" },
        { header: "Credit Total", key: "credit_total", format: "currency", align: "right" },
        { header: "Net Balance", key: "balance", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Accounts", value: p.allFiltered.length, format: "number" },
        { label: "Debit Total", value: round2(p.allFiltered.reduce((s, r) => s + r.debit_total, 0)), format: "currency" },
        { label: "Credit Total", value: round2(p.allFiltered.reduce((s, r) => s + r.credit_total, 0)), format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "trial-balance") {
    const { value, cached, fetchedAt } = await cachedCall(`tb:${qs}`, CACHE_TTL_MS, bypass, () =>
      zohoReportGet(`/reports/trialbalance?${qs}`)
    );
    const groups = value?.trialbalance?.[0]?.account_transactions || [];
    const rows: any[] = [];
    for (const grp of groups) {
      const accType = String(grp.account_type || "other").replace(/_/g, " ");
      for (const acc of grp.account_transactions || []) {
        rows.push({
          account_type: accType.replace(/\b\w/g, (c) => c.toUpperCase()),
          name: acc.name || "-",
          account_code: acc.account_code || "-",
          net_debit: round2(num(acc.net_debit_total)),
          net_credit: round2(num(acc.net_credit_total)),
        });
      }
    }
    const p = applyFilterSortPaginate(rows, filters, ["account_type", "name", "account_code"], "account_type", "asc");
    const deb = round2(p.allFiltered.reduce((s, r) => s + r.net_debit, 0));
    const cred = round2(p.allFiltered.reduce((s, r) => s + r.net_credit, 0));
    return {
      reportId,
      title: "Trial Balance",
      description: "Net debit and credit balances across Asset, Liability, Equity, Income, and Expense accounts.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Account Category", key: "account_type", format: "text" },
        { header: "Account Name", key: "name", format: "text" },
        { header: "Code", key: "account_code", format: "text" },
        { header: "Net Debit", key: "net_debit", format: "currency", align: "right" },
        { header: "Net Credit", key: "net_credit", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Total Accounts", value: p.allFiltered.length, format: "number" },
        { label: "Debit Total", value: deb, format: "currency", tone: "info" },
        { label: "Credit Total", value: cred, format: "currency", tone: "info" },
        { label: "Out of Balance", value: round2(deb - cred), format: "currency", tone: Math.abs(deb - cred) < 1 ? "positive" : "negative" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "journals") {
    const { value, cached, fetchedAt } = await cachedCall(`journals:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchAllZohoList(`/journals?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "journals", 15)
    );
    let rows = value.map((j: any) => ({
      journal_id: String(j.journal_id),
      entry_number: j.entry_number || "-",
      journal_date: j.journal_date || "",
      reference_number: j.reference_number || "-",
      branch_id: String(j.branch_id || ""),
      branch_name: j.branch_name || "-",
      notes: j.notes || "-",
      total: round2(num(j.bcy_total ?? j.total)),
      created_by_name: j.created_by_name || "-",
      status: String(j.status || "published").toLowerCase(),
    }));
    if (filters.branchId && filters.branchId !== "all") rows = rows.filter((r) => matchBranch(r.branch_id, r.branch_name, filters.branchId));
    const p = applyFilterSortPaginate(rows, filters, ["entry_number", "reference_number", "notes", "created_by_name"], "journal_date", "desc");
    return {
      reportId,
      title: "Manual Journals",
      description: "Manual journal entries posted in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Journals",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Entry #", key: "entry_number", format: "text" },
        { header: "Date", key: "journal_date", format: "date" },
        { header: "Reference", key: "reference_number", format: "text" },
        { header: "Notes", key: "notes", format: "text" },
        { header: "Branch", key: "branch_name", format: "text" },
        { header: "Created By", key: "created_by_name", format: "text" },
        { header: "Total Amount", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Journal Entries", value: p.allFiltered.length, format: "number" },
        { label: "Total Journal Value", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "account-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`asum:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [coa, gl] = await Promise.all([
        fetchAllZohoList(`/chartofaccounts`, "chartofaccounts", 10),
        fetchZohoReportRows(`/reports/generalledger?${qs}`, "generalledger"),
      ]);
      const glMap = new Map<string, any>();
      for (const g of gl) glMap.set(String(g.account_id), g);
      return coa.map((a: any) => {
        const g = glMap.get(String(a.account_id));
        return {
          account_name: a.account_name || "-",
          account_code: a.account_code || "-",
          account_type: String(a.account_type || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          debit_total: round2(num(g?.debit_total)),
          credit_total: round2(num(g?.credit_total)),
          balance: round2(num(g?.balance)),
          status: a.is_active ? "active" : "inactive",
        };
      });
    });
    const p = applyFilterSortPaginate(value, filters, ["account_name", "account_code", "account_type"], "account_type", "asc");
    return {
      reportId,
      title: "Account Summary (Chart of Accounts)",
      description: "Full Chart of Accounts paired with period debit, credit, and net balance from Zoho Books.",
      sourceType: "zoho_derived",
      sourceLabel: "Zoho Chart of Accounts + General Ledger",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Account Name", key: "account_name", format: "text" },
        { header: "Code", key: "account_code", format: "text" },
        { header: "Account Type", key: "account_type", format: "text" },
        { header: "Debit Total", key: "debit_total", format: "currency", align: "right" },
        { header: "Credit Total", key: "credit_total", format: "currency", align: "right" },
        { header: "Period Balance", key: "balance", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Accounts", value: p.allFiltered.length, format: "number" },
        { label: "Debit Total", value: round2(p.allFiltered.reduce((s, r) => s + r.debit_total, 0)), format: "currency" },
        { label: "Credit Total", value: round2(p.allFiltered.reduce((s, r) => s + r.credit_total, 0)), format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "budgets-vs-actuals") {
    const { value, cached, fetchedAt } = await cachedCall(`zbudget:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [budgetsRes, bvaRes] = await Promise.all([
        zohoReportGet(`/budgets`).catch(() => ({ budgets: [] })),
        zohoReportGet(`/reports/budgetvsactuals?${qs}`).catch(() => ({ budget_details: {} })),
      ]);
      const budgets = Array.isArray(budgetsRes?.budgets) ? budgetsRes.budgets : [];
      const details = bvaRes?.budget_details;
      const rows = Array.isArray(details)
        ? details.map((d: any) => ({
            name: d.name || "-",
            budget: round2(num(d.budget)),
            actual: round2(num(d.actual)),
            over_budget: round2(num(d.over_budget)),
          }))
        : [];
      return { budgets, rows };
    });
    const p = applyFilterSortPaginate(value.rows, filters, ["name"]);
    return {
      reportId,
      title: "Budgets vs Actuals (Zoho Books)",
      description: "Organization account-level budgets vs actuals configured in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: value.budgets.length === 0
        ? "No account budgets are currently configured inside Zoho Books for this organization. For project-level BOQ budget tracking, open 'Budget vs Actual (BOQ Projects)'."
        : undefined,
      columns: [
        { header: "Account / Category", key: "name", format: "text" },
        { header: "Budget", key: "budget", format: "currency", align: "right" },
        { header: "Actual", key: "actual", format: "currency", align: "right" },
        { header: "Over / (Under) Budget", key: "over_budget", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Zoho Budgets Configured", value: value.budgets.length, format: "number" },
        { label: "Total Budget", value: round2(p.allFiltered.reduce((s, r) => s + r.budget, 0)), format: "currency" },
        { label: "Total Actual", value: round2(p.allFiltered.reduce((s, r) => s + r.actual, 0)), format: "currency" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- I. ACTIVITY & AUDIT ------------------------------------------------
  if (reportId === "zoho-activity-logs") {
    const { value, cached, fetchedAt } = await cachedCall(`zact:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/activitylogs?${qs}`, "activitylogs", undefined, 10)
    );
    const rows = value.map((a: any) => ({
      date: a.date || "",
      user_name: a.user_name || "System",
      role_name: a.role_name || "-",
      transaction_type: a.activity_details?.transaction_type || "-",
      operation_type: a.activity_details?.operation_type || "-",
      transaction_name: a.activity_details?.transaction_name || "-",
      description: a.description || "-",
    }));
    const p = applyFilterSortPaginate(rows, filters, ["user_name", "transaction_type", "transaction_name", "description"], "date", "desc");
    return {
      reportId,
      title: "Zoho Books Activity Logs",
      description: "Audit log of accounting and transaction actions performed inside Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Date", key: "date", format: "date" },
        { header: "User", key: "user_name", format: "text" },
        { header: "Role", key: "role_name", format: "text" },
        { header: "Module", key: "transaction_type", format: "text" },
        { header: "Reference #", key: "transaction_name", format: "text" },
        { header: "Description", key: "description", format: "text" },
      ],
      summaryCards: [
        { label: "Activity Events", value: p.allFiltered.length, format: "number" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "transaction-history") {
    const { value, cached, fetchedAt } = await cachedCall(`txhist:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [invs, bills, cp, vp] = await Promise.all([
        fetchAllZohoList(`/invoices?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "invoices", 10),
        fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "bills", 10),
        fetchZohoReportRows(`/reports/customerpayments?${qs}`, "customer_payments", "customerpayments", 10).catch(() => []),
        fetchZohoReportRows(`/reports/vendorpayments?${qs}`, "vendorpayments", undefined, 10).catch(() => []),
      ]);
      const merged = [
        ...invs.map((i: any) => ({
          date: i.date || "",
          type: "Invoice",
          number: i.invoice_number || "-",
          party: i.customer_name || "-",
          reference: i.reference_number || i.project_name || "-",
          amount: round2(num(i.total)),
          status: String(i.status || "").toLowerCase(),
        })),
        ...bills.map((b: any) => ({
          date: b.date || "",
          type: "Vendor Bill",
          number: b.bill_number || "-",
          party: b.vendor_name || "-",
          reference: b.reference_number || "-",
          amount: round2(num(b.total)),
          status: String(b.status || "").toLowerCase(),
        })),
        ...cp.map((c: any) => ({
          date: c.date || "",
          type: "Payment Received",
          number: c.payment_number || "-",
          party: c.customer_name || "-",
          reference: c.invoice_numbers || "-",
          amount: round2(num(c.bcy_amount ?? c.amount)),
          status: "received",
        })),
        ...vp.map((v: any) => ({
          date: v.date || "",
          type: "Payment Made",
          number: v.payment_number || "-",
          party: v.vendor_name || "-",
          reference: v.bill_numbers || "-",
          amount: round2(num(v.bcy_amount ?? v.amount)),
          status: String(v.paymentstatus || "paid").toLowerCase(),
        })),
      ];
      return merged;
    });
    let rows = value;
    if (filters.status && filters.status !== "all") {
      const targetStatus = filters.status.toLowerCase();
      rows = rows.filter((r) => r.status === targetStatus);
    }
    const p = applyFilterSortPaginate(rows, filters, ["type", "number", "party", "reference"], "date", "desc");
    return {
      reportId,
      title: "Transaction History",
      description: "Unified chronological ledger of Invoices, Vendor Bills, Customer Receipts, and Vendor Payments.",
      sourceType: "zoho_derived",
      sourceLabel: "Unified Zoho Books Transactions",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Date", key: "date", format: "date" },
        { header: "Type", key: "type", format: "text" },
        { header: "Document #", key: "number", format: "text" },
        { header: "Customer / Vendor", key: "party", format: "text" },
        { header: "Reference", key: "reference", format: "text" },
        { header: "Amount", key: "amount", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Transactions", value: p.allFiltered.length, format: "number" },
        { label: "Invoices", value: p.allFiltered.filter((r) => r.type === "Invoice").length, format: "number" },
        { label: "Vendor Bills", value: p.allFiltered.filter((r) => r.type === "Vendor Bill").length, format: "number" },
        { label: "Payments (In + Out)", value: p.allFiltered.filter((r) => r.type.startsWith("Payment")).length, format: "number" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  // ---- ADDITIONAL PURCHASES / IT & GST FILING REGISTERS -----------------
  if (reportId === "expenses-by-category") {
    const { value, cached, fetchedAt } = await cachedCall(`ebc:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchZohoReportRows(`/reports/expensesbycategory?${qs}`, "expense")
    );
    const rows = value.map((e: any) => {
      const excl = round2(num(e.amount));
      const incl = round2(num(e.amount_with_tax ?? e.amount));
      return {
        account_name: e.account_name || "Uncategorized",
        amount_excl_tax: excl,
        tax_amount: round2(Math.max(incl - excl, 0)),
        amount_with_tax: incl,
      };
    });
    const p = applyFilterSortPaginate(rows, filters, ["account_name"], "amount_with_tax", "desc");
    const totExcl = round2(p.allFiltered.reduce((s, r) => s + r.amount_excl_tax, 0));
    const totTax = round2(p.allFiltered.reduce((s, r) => s + r.tax_amount, 0));
    const totIncl = round2(p.allFiltered.reduce((s, r) => s + r.amount_with_tax, 0));
    return {
      reportId,
      title: "Expenses by Category",
      description: "Non-bill operating & direct expenses grouped by expense ledger account in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Official Report",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Expense Account", key: "account_name", format: "text" },
        { header: "Amount (Excl. Tax)", key: "amount_excl_tax", format: "currency", align: "right" },
        { header: "Tax Amount", key: "tax_amount", format: "currency", align: "right" },
        { header: "Total (Incl. Tax)", key: "amount_with_tax", format: "currency", align: "right" },
      ],
      summaryCards: [
        { label: "Expense Categories", value: p.allFiltered.length, format: "number" },
        { label: "Taxable Expenses", value: totExcl, format: "currency" },
        { label: "Input Tax", value: totTax, format: "currency" },
        { label: "Total Expenses", value: totIncl, format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "expense-details") {
    const { value, cached, fetchedAt } = await cachedCall(`exps:${qs}`, CACHE_TTL_MS, bypass, () =>
      fetchAllZohoList(`/expenses?date_start=${dw.fromDate}&date_end=${dw.toDate}`, "expenses", 20)
    );
    let rows = value.map((e: any) => {
      const excl = round2(num(e.bcy_total_without_tax ?? e.total_without_tax ?? e.total));
      const total = round2(num(e.bcy_total ?? e.total));
      return {
        date: e.date || "",
        reference_number: e.reference_number || "-",
        account_name: e.account_name || "-",
        paid_through: e.paid_through_account_name || "-",
        vendor_id: String(e.vendor_id || ""),
        vendor_name: e.vendor_name || "-",
        customer_name: e.customer_name || "-",
        user_name: e.user_name || "-",
        branch_id: String(e.branch_id || ""),
        branch_name: e.branch_name || "-",
        taxable_amount: excl,
        tax_amount: round2(Math.max(total - excl, 0)),
        total,
        status: String(e.status || "recorded").toLowerCase(),
      };
    });
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r) => r.vendor_id === filters.vendorId);
    if (filters.branchId && filters.branchId !== "all") rows = rows.filter((r) => matchBranch(r.branch_id, r.branch_name, filters.branchId));
    const p = applyFilterSortPaginate(rows, filters, ["reference_number", "account_name", "vendor_name", "customer_name", "paid_through", "user_name"], "date", "desc");
    return {
      reportId,
      title: "Expense Details",
      description: "Detailed register of direct expenses, reimbursements, and petty cash entries in Zoho Books.",
      sourceType: "zoho_api",
      sourceLabel: "Zoho Books Expenses",
      dateWindow: dw,
      fetchedAt,
      cached,
      columns: [
        { header: "Date", key: "date", format: "date" },
        { header: "Reference #", key: "reference_number", format: "text" },
        { header: "Expense Account", key: "account_name", format: "text" },
        { header: "Paid Through", key: "paid_through", format: "text" },
        { header: "Vendor", key: "vendor_name", format: "text" },
        { header: "Customer / Project", key: "customer_name", format: "text" },
        { header: "Taxable", key: "taxable_amount", format: "currency", align: "right" },
        { header: "Tax", key: "tax_amount", format: "currency", align: "right" },
        { header: "Total", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Total Expenses", value: p.allFiltered.length, format: "number" },
        { label: "Taxable Amount", value: round2(p.allFiltered.reduce((s, r) => s + r.taxable_amount, 0)), format: "currency" },
        { label: "Tax Amount", value: round2(p.allFiltered.reduce((s, r) => s + r.tax_amount, 0)), format: "currency" },
        { label: "Grand Total", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "gst-sales-register" || reportId === "hsn-summary") {
    const { value, cached, fetchedAt } = await cachedCall(`gst_inv_det:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const [invs, customers] = await Promise.all([
        fetchAllZohoList(`/invoices?date_start=${dw.fromDate}&date_end=${dw.toDate}&sort_column=date&sort_order=D`, "invoices", 15),
        fetchAllZohoList(`/contacts?contact_type=customer`, "contacts", 10).catch(() => []),
      ]);
      const validInvs = invs.filter((i: any) => !["draft", "void"].includes(String(i.status || "").toLowerCase()));
      const custGstin = new Map<string, string>();
      for (const c of customers) {
        if (c?.contact_id && c?.gst_no) custGstin.set(String(c.contact_id), String(c.gst_no));
      }
      const { details, truncated, totalCount } = await fetchDocDetailsBatched<any>(
        validInvs,
        "invoice_id",
        "/invoices",
        "invoice",
        120
      );

      const invRows = details.map((inv: any) => {
        const split = splitGstTaxList(inv.taxes, inv.line_items);
        return {
          invoice_number: inv.invoice_number || "-",
          date: inv.date || "",
          customer_id: String(inv.customer_id || ""),
          customer_name: inv.customer_name || "-",
          customer_gstin: inv.gst_no || custGstin.get(String(inv.customer_id || "")) || "Unregistered",
          place_of_supply: inv.place_of_supply || "-",
          gst_treatment: inv.gst_treatment || "-",
          taxable_value: round2(num(inv.sub_total)),
          cgst: split.cgst,
          sgst: split.sgst,
          igst: split.igst,
          total_tax: round2(num(inv.tax_total)),
          total: round2(num(inv.total)),
          status: String(inv.status || "").toLowerCase(),
        };
      });

      // HSN / SAC Summary aggregation across all line items of valid invoices
      const hsnMap = new Map<string, any>();
      for (const inv of details) {
        for (const li of Array.isArray(inv.line_items) ? inv.line_items : []) {
          const hsn = String(li.hsn_or_sac || "").trim() || "Unspecified";
          const unit = String(li.unit || "-").trim() || "-";
          const key = `${hsn}||${unit}`;
          const split = splitGstTaxList([], [li]);
          const taxable = round2(num(li.item_total));
          const taxTot = round2(split.cgst + split.sgst + split.igst + split.cess);
          const cur = hsnMap.get(key) || {
            hsn_or_sac: hsn,
            sample_item: li.name || "-",
            unit,
            quantity: 0,
            taxable_value: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            total_tax: 0,
            total_value: 0,
          };
          cur.quantity = round2(cur.quantity + num(li.quantity));
          cur.taxable_value = round2(cur.taxable_value + taxable);
          cur.cgst = round2(cur.cgst + split.cgst);
          cur.sgst = round2(cur.sgst + split.sgst);
          cur.igst = round2(cur.igst + split.igst);
          cur.total_tax = round2(cur.total_tax + taxTot);
          cur.total_value = round2(cur.total_value + taxable + taxTot);
          hsnMap.set(key, cur);
        }
      }
      const hsnRows = Array.from(hsnMap.values());
      return { invRows, hsnRows, truncated, totalCount };
    });

    const truncNote = value.truncated
      ? `Showing detailed GST breakdown for the most recent 120 of ${value.totalCount} invoices in this range. Select a monthly or quarterly period for 100% coverage.`
      : "Excludes Draft and Void invoices. Derived from Zoho Books invoice details and customer GST records for GSTR-1 reconciliation.";

    if (reportId === "hsn-summary") {
      const p = applyFilterSortPaginate(value.hsnRows, filters, ["hsn_or_sac", "sample_item", "unit"], "taxable_value", "desc");
      return {
        reportId,
        title: "HSN / SAC Outward Summary",
        description: "HSN/SAC-wise quantity, taxable value, and CGST/SGST/IGST breakdown from Zoho sales invoices.",
        sourceType: "zoho_derived",
        sourceLabel: "Calculated from Zoho Invoice Line Items",
        dateWindow: dw,
        fetchedAt,
        cached,
        note: truncNote,
        columns: [
          { header: "HSN / SAC", key: "hsn_or_sac", format: "text" },
          { header: "Sample Item", key: "sample_item", format: "text" },
          { header: "Unit", key: "unit", format: "text" },
          { header: "Total Qty", key: "quantity", format: "number", align: "right" },
          { header: "Taxable Value", key: "taxable_value", format: "currency", align: "right" },
          { header: "CGST", key: "cgst", format: "currency", align: "right" },
          { header: "SGST", key: "sgst", format: "currency", align: "right" },
          { header: "IGST", key: "igst", format: "currency", align: "right" },
          { header: "Total Tax", key: "total_tax", format: "currency", align: "right" },
          { header: "Total Value", key: "total_value", format: "currency", align: "right" },
        ],
        summaryCards: [
          { label: "Unique HSN/SAC", value: p.allFiltered.length, format: "number" },
          { label: "Total Taxable", value: round2(p.allFiltered.reduce((s, r) => s + r.taxable_value, 0)), format: "currency" },
          { label: "Total Output GST", value: round2(p.allFiltered.reduce((s, r) => s + r.total_tax, 0)), format: "currency", tone: "info" },
          { label: "Total Value", value: round2(p.allFiltered.reduce((s, r) => s + r.total_value, 0)), format: "currency", tone: "positive" },
        ],
        records: p.records,
        pagination: p.pagination,
      };
    }

    let rows = value.invRows;
    if (filters.customerId && filters.customerId !== "all") rows = rows.filter((r: any) => r.customer_id === filters.customerId);
    const p = applyFilterSortPaginate(rows, filters, ["invoice_number", "customer_name", "customer_gstin", "place_of_supply"], "date", "desc");
    return {
      reportId,
      title: "GST Sales Register (GSTR-1 Check)",
      description: "Invoice-wise customer GSTIN, place of supply, taxable value, and CGST/SGST/IGST split.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Invoices",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: truncNote,
      columns: [
        { header: "Invoice #", key: "invoice_number", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Customer Name", key: "customer_name", format: "text" },
        { header: "Customer GSTIN", key: "customer_gstin", format: "text" },
        { header: "POS", key: "place_of_supply", format: "text" },
        { header: "Taxable Value", key: "taxable_value", format: "currency", align: "right" },
        { header: "CGST", key: "cgst", format: "currency", align: "right" },
        { header: "SGST", key: "sgst", format: "currency", align: "right" },
        { header: "IGST", key: "igst", format: "currency", align: "right" },
        { header: "Invoice Total", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Valid Invoices", value: p.allFiltered.length, format: "number" },
        { label: "Taxable Value", value: round2(p.allFiltered.reduce((s, r) => s + r.taxable_value, 0)), format: "currency" },
        { label: "CGST + SGST", value: round2(p.allFiltered.reduce((s, r) => s + r.cgst + r.sgst, 0)), format: "currency" },
        { label: "IGST", value: round2(p.allFiltered.reduce((s, r) => s + r.igst, 0)), format: "currency" },
        { label: "Total Sales", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency", tone: "positive" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  if (reportId === "gst-purchase-register") {
    const { value, cached, fetchedAt } = await cachedCall(`gst_bill_det:${qs}`, CACHE_TTL_MS, bypass, async () => {
      const bills = await fetchAllZohoList(`/bills?date_start=${dw.fromDate}&date_end=${dw.toDate}&sort_column=date&sort_order=D`, "bills", 15);
      const validBills = bills.filter((b: any) => !["draft", "void"].includes(String(b.status || "").toLowerCase()));

      // Reuse already-synced zoho_bills.raw from local DB where signature matches to save Zoho API calls
      const ids = validBills.map((b: any) => String(b.bill_id));
      const localMap = new Map<string, any>();
      if (ids.length > 0 && getCurrentZohoOrgId() === null) {
        const lr = await query(
          `SELECT zoho_bill_id, zoho_last_modified, raw FROM zoho_bills WHERE zoho_bill_id = ANY($1::text[]) AND raw IS NOT NULL`,
          [ids]
        ).catch(() => ({ rows: [] }));
        for (const r of lr.rows) {
          localMap.set(String(r.zoho_bill_id), { mod: r.zoho_last_modified, raw: typeof r.raw === "string" ? JSON.parse(r.raw) : r.raw });
        }
      }

      const cachedDetails: any[] = [];
      const toFetch: any[] = [];
      for (const b of validBills) {
        const hit = localMap.get(String(b.bill_id));
        if (hit && hit.mod && hit.mod === b.last_modified_time && hit.raw) {
          cachedDetails.push(hit.raw);
        } else {
          toFetch.push(b);
        }
      }

      const maxRemote = Math.max(120 - cachedDetails.length, 40);
      const { details: fetched, truncated, totalCount } = await fetchDocDetailsBatched<any>(
        toFetch,
        "bill_id",
        "/bills",
        "bill",
        maxRemote
      );

      const allDetails = [...cachedDetails, ...fetched];
      const billRows = allDetails.map((b: any) => {
        const split = splitGstTaxList(b.taxes, b.line_items);
        return {
          bill_number: b.bill_number || "-",
          date: b.date || "",
          vendor_id: String(b.vendor_id || ""),
          vendor_name: b.vendor_name || "-",
          vendor_gstin: b.gst_no || "Unregistered",
          source_of_supply: b.source_of_supply || "-",
          gst_treatment: b.gst_treatment || "-",
          taxable_value: round2(num(b.sub_total)),
          cgst: split.cgst,
          sgst: split.sgst,
          igst: split.igst,
          tds: round2(num(b.tds_amount ?? b.tds_total)),
          total_tax: round2(num(b.tax_total)),
          total: round2(num(b.total)),
          status: String(b.status || "").toLowerCase(),
        };
      });

      return { billRows, truncated, totalCount: validBills.length };
    });

    let rows = value.billRows;
    if (filters.vendorId && filters.vendorId !== "all") rows = rows.filter((r: any) => r.vendor_id === filters.vendorId);
    const p = applyFilterSortPaginate(rows, filters, ["bill_number", "vendor_name", "vendor_gstin", "source_of_supply"], "date", "desc");
    return {
      reportId,
      title: "GST Purchase Register (GSTR-2B Check)",
      description: "Vendor bill-wise GSTIN, source of supply, taxable value, and CGST/SGST/IGST breakdown for ITC matching.",
      sourceType: "zoho_derived",
      sourceLabel: "Calculated from Zoho Bills",
      dateWindow: dw,
      fetchedAt,
      cached,
      note: value.truncated
        ? `Showing detailed GST breakdown for ${rows.length} of ${value.totalCount} bills in this range. Narrow the date range to a month or quarter for full bill-level coverage.`
        : "Excludes Draft and Void bills. Reuses synced bill details where up-to-date and fetches remaining bills live from Zoho Books.",
      columns: [
        { header: "Bill #", key: "bill_number", format: "text" },
        { header: "Bill Date", key: "date", format: "date" },
        { header: "Vendor Name", key: "vendor_name", format: "text" },
        { header: "Vendor GSTIN", key: "vendor_gstin", format: "text" },
        { header: "State", key: "source_of_supply", format: "text" },
        { header: "Taxable Value", key: "taxable_value", format: "currency", align: "right" },
        { header: "CGST", key: "cgst", format: "currency", align: "right" },
        { header: "SGST", key: "sgst", format: "currency", align: "right" },
        { header: "IGST", key: "igst", format: "currency", align: "right" },
        { header: "Bill Total", key: "total", format: "currency", align: "right" },
        { header: "Status", key: "status", format: "status", align: "center" },
      ],
      summaryCards: [
        { label: "Valid Bills", value: p.allFiltered.length, format: "number" },
        { label: "Taxable Purchases", value: round2(p.allFiltered.reduce((s, r) => s + r.taxable_value, 0)), format: "currency" },
        { label: "Input CGST+SGST", value: round2(p.allFiltered.reduce((s, r) => s + r.cgst + r.sgst, 0)), format: "currency", tone: "positive" },
        { label: "Input IGST", value: round2(p.allFiltered.reduce((s, r) => s + r.igst, 0)), format: "currency", tone: "positive" },
        { label: "Total Billed", value: round2(p.allFiltered.reduce((s, r) => s + r.total, 0)), format: "currency", tone: "info" },
      ],
      records: p.records,
      pagination: p.pagination,
    };
  }

  throw new ZohoReportError("UNKNOWN_REPORT", `Report '${reportId}' is not recognized.`, 404);
}
