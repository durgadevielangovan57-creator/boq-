/**
 * =====================================================================
 * ZOHO BOOKS – VENDOR BILLS DOWNLOAD & MONTHLY GST REPORTS SERVICE
 * ---------------------------------------------------------------------
 * Strictly additive & READ-ONLY toward Zoho Books and existing BOQ
 * modules. Never modifies POs, Bills, Invoices, Vendors, or OAuth flows.
 *
 * Reuses:
 * - server/zoho/api_client.ts (zohoApiRequest, org id, api domain)
 * - server/zoho/token_service.ts (OAuth access token + refresh)
 * - server/zoho/org_connection.ts (per-company Zoho org context)
 * - server/zoho/reports_service.ts (zohoReportGet, ZohoReportError)
 * - Existing DB table: zoho_bill_project_map (map_type = 'zoho_project')
 * - Existing DB table (SELECT only): boq_projects, zoho_bills
 * =====================================================================
 */

import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import zlib from "zlib";
import * as XLSX from "xlsx";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { query } from "../db/client";
import {
  zohoApiRequest,
  ZOHO_BOOKS_API_DOMAIN,
  ZOHO_BOOKS_ORGANIZATION_ID,
} from "./api_client";
import {
  getZohoAccessToken,
  invalidateCachedZohoAccessToken,
  isZohoConfigured,
} from "./token_service";
import {
  getCurrentOrgZohoTarget,
  getCurrentZohoOrgId,
} from "./org_connection";
import { zohoReportGet, ZohoReportError } from "./reports_service";
import { buildZipBuffer, ZipEntry } from "./zip_builder";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const num = (v: any): number => {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Controlled Temporary Storage for ZIP Downloads (auto-expiring, user-scoped)
// ---------------------------------------------------------------------------

const TEMP_EXPORT_DIR = path.join(os.tmpdir(), "boq_zoho_exports");
const TEMP_TTL_MS = 20 * 60 * 1000; // 20 minutes

interface TempZipMeta {
  token: string;
  filePath: string;
  filename: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  sizeBytes: number;
}

const tempDownloads = new Map<string, TempZipMeta>();

function ensureTempDir() {
  if (!fs.existsSync(TEMP_EXPORT_DIR)) {
    fs.mkdirSync(TEMP_EXPORT_DIR, { recursive: true });
  }
}

export function cleanupExpiredTempFiles() {
  const now = Date.now();
  Array.from(tempDownloads.entries()).forEach(([token, meta]) => {
    if (now > meta.expiresAt) {
      tempDownloads.delete(token);
      fs.promises.unlink(meta.filePath).catch(() => {});
    }
  });
  // Sweep orphaned files older than 30 min on disk
  if (fs.existsSync(TEMP_EXPORT_DIR)) {
    fs.readdir(TEMP_EXPORT_DIR, (err, files) => {
      if (err) return;
      for (const f of files) {
        const fp = path.join(TEMP_EXPORT_DIR, f);
        fs.stat(fp, (sErr, st) => {
          if (!sErr && now - st.mtimeMs > 30 * 60 * 1000) {
            fs.unlink(fp, () => {});
          }
        });
      }
    });
  }
}

function storeTempZip(filename: string, buf: Buffer, userId: string): { token: string; expiresAt: string; sizeBytes: number } {
  cleanupExpiredTempFiles();
  ensureTempDir();
  const token = crypto.randomBytes(24).toString("hex");
  const safeFile = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = path.join(TEMP_EXPORT_DIR, `${token}_${safeFile}`);
  fs.writeFileSync(filePath, buf);
  const now = Date.now();
  const expiresAt = now + TEMP_TTL_MS;
  tempDownloads.set(token, {
    token,
    filePath,
    filename: safeFile,
    userId,
    createdAt: now,
    expiresAt,
    sizeBytes: buf.length,
  });
  return { token, expiresAt: new Date(expiresAt).toISOString(), sizeBytes: buf.length };
}

export function consumeTempZip(token: string, userId: string): TempZipMeta | null {
  cleanupExpiredTempFiles();
  const meta = tempDownloads.get(token);
  if (!meta) return null;
  if (meta.userId !== userId) return null;
  if (Date.now() > meta.expiresAt || !fs.existsSync(meta.filePath)) {
    tempDownloads.delete(token);
    return null;
  }
  return meta;
}

// ---------------------------------------------------------------------------
// Zoho Binary Fetch Helper (attachments & ?accept=pdf)
// ---------------------------------------------------------------------------

async function zohoBinaryGet(zohoPath: string): Promise<{ ok: boolean; status: number; contentType: string; filename: string; buffer: Buffer }> {
  const ctxOrg = getCurrentZohoOrgId();
  if (ctxOrg === null && (!isZohoConfigured() || !ZOHO_BOOKS_ORGANIZATION_ID)) {
    throw new ZohoReportError("ZOHO_NOT_CONFIGURED", "Zoho Books is not configured.", 503);
  }
  const orgTarget = await getCurrentOrgZohoTarget();
  const baseDomain = orgTarget ? orgTarget.apiDomain : ZOHO_BOOKS_API_DOMAIN;
  const orgId = orgTarget ? orgTarget.zohoOrgId : ZOHO_BOOKS_ORGANIZATION_ID;

  const url = new URL(`/books/v3${zohoPath}`, baseDomain);
  if (!url.searchParams.has("organization_id")) {
    url.searchParams.set("organization_id", orgId);
  }

  for (let attempt = 1; attempt <= 4; attempt++) {
    const token = await getZohoAccessToken();
    let res = await fetch(url.toString(), {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${token}` },
    });

    if (res.status === 401) {
      invalidateCachedZohoAccessToken();
      const fresh = await getZohoAccessToken();
      res = await fetch(url.toString(), {
        method: "GET",
        headers: { Authorization: `Zoho-oauthtoken ${fresh}` },
      });
    }

    if (res.status === 429) {
      if (attempt < 4) {
        await sleep(1500 * attempt);
        continue;
      }
      throw new ZohoReportError("ZOHO_RATE_LIMITED", "Zoho Books rate limit reached.", 429);
    }

    if (res.status >= 500 && attempt < 4) {
      await sleep(800 * attempt);
      continue;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const cd = res.headers.get("content-disposition") || "";
    const match = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
    const filename = match ? decodeURIComponent(match[1]) : "";
    return {
      ok: res.ok,
      status: res.status,
      contentType: res.headers.get("content-type") || "application/octet-stream",
      filename,
      buffer: buf,
    };
  }
  throw new ZohoReportError("ZOHO_UNAVAILABLE", "Unable to download file from Zoho Books.", 502);
}

async function fetchAllZohoPaged(basePath: string, key: string, maxPages = 25): Promise<any[]> {
  const out: any[] = [];
  const sep = basePath.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(120);
    const data = await zohoReportGet(`${basePath}${sep}per_page=200&page=${page}`);
    const arr = Array.isArray(data?.[key]) ? data[key] : [];
    out.push(...arr);
    if (!data?.page_context?.has_more_page) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. PROJECT MAPPING (Reuses existing zoho_bill_project_map table)
// ---------------------------------------------------------------------------

async function ensureMappingTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS zoho_bill_project_map (
      map_type TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      project_id VARCHAR(100) NOT NULL,
      label TEXT,
      mapped_by TEXT,
      mapped_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (map_type, ref_id),
      CHECK (map_type IN ('zoho_project', 'bill'))
    )
  `);
}

let zohoProjectsCache: { at: number; scope: string; list: any[] } | null = null;

async function listZohoProjects(refresh = false) {
  const scope = String(getCurrentZohoOrgId() ?? ZOHO_BOOKS_ORGANIZATION_ID ?? "global");
  if (!refresh && zohoProjectsCache && zohoProjectsCache.scope === scope && Date.now() - zohoProjectsCache.at < 3 * 60 * 1000) {
    return zohoProjectsCache.list;
  }
  const raw = await fetchAllZohoPaged(`/projects`, "projects", 20);
  const list = raw.map((p: any) => ({
    zohoProjectId: String(p.project_id),
    projectName: String(p.project_name || ""),
    customerName: String(p.customer_name || ""),
    status: String(p.status || "active").toLowerCase(),
  }));
  zohoProjectsCache = { at: Date.now(), scope, list };
  return list;
}

export async function getProjectMappingOverview(refresh = false) {
  await ensureMappingTable();
  let zohoWarning: string | null = null;
  const [boqRes, zohoProjects, mapRes] = await Promise.all([
    query(`SELECT id, name, client, status FROM boq_projects ORDER BY name ASC`),
    listZohoProjects(refresh).catch((err: any) => {
      if (err instanceof ZohoReportError && ["ZOHO_SCOPE_MISSING", "ZOHO_AUTH_FAILED", "ZOHO_NOT_CONFIGURED"].includes(err.code)) {
        zohoWarning =
          `${err.message} Required Zoho Books OAuth scopes for this server's ZOHO_BOOKS_REFRESH_TOKEN: ` +
          `ZohoBooks.projects.READ (to list Zoho projects), ZohoBooks.bills.READ, ZohoBooks.documents.READ (for bill attachments), ` +
          `ZohoBooks.invoices.READ, ZohoBooks.creditnotes.READ, ZohoBooks.reports.READ — or ZohoBooks.fullaccess.all.`;
        return [];
      }
      throw err;
    }),
    query(`SELECT map_type, ref_id, project_id, label, mapped_by, mapped_at FROM zoho_bill_project_map WHERE map_type = 'zoho_project' ORDER BY mapped_at DESC`),
  ]);

  const boqProjects = boqRes.rows.map((r: any) => ({
    boqProjectId: String(r.id),
    boqProjectName: String(r.name || ""),
    client: String(r.client || ""),
    status: String(r.status || ""),
  }));

  const boqById = new Map<string, (typeof boqProjects)[number]>();
  for (const p of boqProjects) boqById.set(p.boqProjectId, p);

  const zohoById = new Map<string, (typeof zohoProjects)[number]>();
  for (const z of zohoProjects) zohoById.set(z.zohoProjectId, z);

  const mapByBoqId = new Map<string, any>();
  const mapByZohoId = new Map<string, any>();
  for (const m of mapRes.rows) {
    const item = {
      boqProjectId: String(m.project_id),
      boqProjectName: boqById.get(String(m.project_id))?.boqProjectName || String(m.project_id),
      client: boqById.get(String(m.project_id))?.client || "",
      zohoProjectId: String(m.ref_id),
      zohoProjectName: zohoById.get(String(m.ref_id))?.projectName || m.label || String(m.ref_id),
      zohoCustomerName: zohoById.get(String(m.ref_id))?.customerName || "",
      mappedBy: m.mapped_by || "Admin",
      mappedAt: m.mapped_at,
    };
    mapByBoqId.set(item.boqProjectId, item);
    mapByZohoId.set(item.zohoProjectId, item);
  }

  const mappings = Array.from(mapByZohoId.values());
  const unmappedBoqProjects = boqProjects.filter((p) => !mapByBoqId.has(p.boqProjectId));
  const unmappedZohoProjects = zohoProjects.filter((z) => !mapByZohoId.has(z.zohoProjectId));

  return {
    boqProjects,
    zohoProjects,
    mappings,
    unmappedBoqProjects,
    unmappedZohoProjects,
    zohoWarning,
  };
}

export async function saveProjectMapping(args: {
  boqProjectId: string;
  zohoProjectId: string;
  mappedBy: string;
  confirmReassign?: boolean;
}) {
  await ensureMappingTable();
  const { boqProjectId, zohoProjectId, mappedBy, confirmReassign } = args;
  if (!boqProjectId || !zohoProjectId) {
    throw new ZohoReportError("BAD_REQUEST", "Both BOQ Project and Zoho Books Project are required.", 400);
  }

  const boqRes = await query(`SELECT id, name FROM boq_projects WHERE id = $1`, [boqProjectId]);
  if (boqRes.rows.length === 0) {
    throw new ZohoReportError("NOT_FOUND", "Selected BOQ project was not found.", 404);
  }

  const zohoList = await listZohoProjects(false);
  const zohoProj = zohoList.find((z) => z.zohoProjectId === zohoProjectId);
  if (!zohoProj) {
    throw new ZohoReportError("NOT_FOUND", "Selected Zoho Books project was not found.", 404);
  }

  // Guard 1: Prevent one Zoho Books project from accidentally mapping to multiple BOQ projects
  const existingZoho = await query(
    `SELECT project_id, label FROM zoho_bill_project_map WHERE map_type = 'zoho_project' AND ref_id = $1`,
    [zohoProjectId]
  );
  if (existingZoho.rows.length > 0 && String(existingZoho.rows[0].project_id) !== boqProjectId && !confirmReassign) {
    const otherBoq = await query(`SELECT name FROM boq_projects WHERE id = $1`, [existingZoho.rows[0].project_id]);
    const otherName = otherBoq.rows[0]?.name || existingZoho.rows[0].project_id;
    throw new ZohoReportError(
      "ZOHO_PROJECT_ALREADY_MAPPED",
      `Zoho project "${zohoProj.projectName}" is already mapped to BOQ project "${otherName}". Remove or edit that mapping first.`,
      409
    );
  }

  // Guard 2: If this BOQ project was previously mapped to a different Zoho project, replace cleanly on edit
  await query(
    `DELETE FROM zoho_bill_project_map WHERE map_type = 'zoho_project' AND project_id = $1 AND ref_id <> $2`,
    [boqProjectId, zohoProjectId]
  );

  await query(
    `INSERT INTO zoho_bill_project_map (map_type, ref_id, project_id, label, mapped_by, mapped_at)
     VALUES ('zoho_project', $1, $2, $3, $4, NOW())
     ON CONFLICT (map_type, ref_id) DO UPDATE SET
       project_id = EXCLUDED.project_id,
       label = EXCLUDED.label,
       mapped_by = EXCLUDED.mapped_by,
       mapped_at = NOW()`,
    [zohoProjectId, boqProjectId, zohoProj.projectName, mappedBy]
  );

  return {
    boqProjectId,
    boqProjectName: boqRes.rows[0].name,
    zohoProjectId,
    zohoProjectName: zohoProj.projectName,
    mappedBy,
    mappedAt: new Date().toISOString(),
  };
}

export async function removeProjectMapping(boqProjectId: string) {
  await ensureMappingTable();
  const res = await query(
    `DELETE FROM zoho_bill_project_map WHERE map_type = 'zoho_project' AND project_id = $1 RETURNING ref_id`,
    [boqProjectId]
  );
  return { removed: res.rows.length };
}

// ---------------------------------------------------------------------------
// 2. PROJECT-WISE VENDOR BILLS & ATTACHMENT ZIP DOWNLOAD
// ---------------------------------------------------------------------------

function sanitizeFilenamePart(s: string, fallback = "Unknown"): string {
  const cleaned = String(s || "")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  return (cleaned || fallback).slice(0, 60);
}

function resolveAttachmentExt(fileName: string, contentType: string): string {
  const extMatch = String(fileName || "").match(/\.([a-zA-Z0-9]{2,5})$/);
  if (extMatch) return `.${extMatch[1].toLowerCase()}`;
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("pdf")) return ".pdf";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  return ".pdf";
}

export function formatAttachmentFilename(
  vendorName: string,
  billNumber: string,
  billDate: string,
  ext: string,
  indexSuffix?: number
): string {
  const v = sanitizeFilenamePart(vendorName, "Vendor");
  const b = sanitizeFilenamePart(billNumber, "Bill");
  const d = /^\d{4}-\d{2}-\d{2}/.test(billDate || "") ? billDate.slice(0, 10) : "NoDate";
  const suffix = indexSuffix ? `_${indexSuffix}` : "";
  return `${v}_${b}_${d}${suffix}${ext}`;
}

async function getMappedZohoProject(boqProjectId: string) {
  await ensureMappingTable();
  const res = await query(
    `SELECT m.ref_id AS zoho_project_id, m.label AS zoho_project_name, p.name AS boq_project_name
       FROM zoho_bill_project_map m
       JOIN boq_projects p ON p.id = m.project_id
      WHERE m.map_type = 'zoho_project' AND m.project_id = $1
      LIMIT 1`,
    [boqProjectId]
  );
  if (res.rows.length === 0) {
    throw new ZohoReportError(
      "PROJECT_NOT_MAPPED",
      "This BOQ project is not mapped to a Zoho Books project yet. Map it in the Project Mapping tab first.",
      400
    );
  }
  return {
    boqProjectId,
    boqProjectName: String(res.rows[0].boq_project_name),
    zohoProjectId: String(res.rows[0].zoho_project_id),
    zohoProjectName: String(res.rows[0].zoho_project_name || res.rows[0].zoho_project_id),
  };
}

const periodBillsCache = new Map<string, { expiresAt: number; data: any }>();

export async function listBillsWithAttachmentsAndPos(args: {
  scope: "project" | "all";
  boqProjectId?: string;
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
  allDates?: boolean;
  refresh?: boolean;
}) {
  const orgScope = String(getCurrentZohoOrgId() ?? ZOHO_BOOKS_ORGANIZATION_ID ?? "global");
  const hasDateFilter = Boolean(args.fromDate || args.toDate || args.month || args.financialYear);
  const resolvedPeriod =
    !args.allDates && (args.scope === "all" || hasDateFilter)
      ? resolveIndianGstPeriod({
          financialYear: args.financialYear,
          month: args.month,
          fromDate: args.fromDate,
          toDate: args.toDate,
        })
      : null;

  const mapping =
    args.scope === "project"
      ? await getMappedZohoProject(String(args.boqProjectId || ""))
      : null;

  const cacheKey = `${orgScope}:${args.scope}:${mapping?.boqProjectId || "all"}:${resolvedPeriod?.fromDate || "all"}:${resolvedPeriod?.toDate || "all"}`;
  if (!args.refresh) {
    const hit = periodBillsCache.get(cacheKey);
    if (hit && Date.now() < hit.expiresAt) {
      return hit.data;
    }
  }

  const queryParts = ["sort_column=date", "sort_order=D"];
  if (mapping) {
    queryParts.push(`project_id=${encodeURIComponent(mapping.zohoProjectId)}`);
  }
  if (resolvedPeriod) {
    queryParts.push(`date_start=${encodeURIComponent(resolvedPeriod.fromDate)}`);
    queryParts.push(`date_end=${encodeURIComponent(resolvedPeriod.toDate)}`);
  }

  const headers = await fetchAllZohoPaged(`/bills?${queryParts.join("&")}`, "bills", 25);

  // Check read-only local zoho_bills cache first so large multi-month listings stay fast (< 5s)
  const headerIds = headers.map((h) => String(h.bill_id)).filter(Boolean);
  const cachedDetailById = new Map<string, any>();
  if (headerIds.length > 0) {
    const dbCached = await query(
      `SELECT zoho_bill_id, sub_total, tax_total, zoho_project_id, zoho_project_name, zoho_purchaseorder_ids, raw
         FROM zoho_bills
        WHERE zoho_bill_id = ANY($1)`,
      [headerIds]
    ).catch(() => ({ rows: [] as any[] }));
    for (const r of dbCached.rows) {
      if (r.raw && typeof r.raw === "object") {
        cachedDetailById.set(String(r.zoho_bill_id), r.raw);
      } else {
        cachedDetailById.set(String(r.zoho_bill_id), {
          sub_total: r.sub_total,
          tax_total: r.tax_total,
          project_id: r.zoho_project_id,
          project_name: r.zoho_project_name,
          purchaseorder_ids: Array.isArray(r.zoho_purchaseorder_ids) ? r.zoho_purchaseorder_ids : [],
        });
      }
    }
  }

  const missingHeaders = headers.filter((h) => !cachedDetailById.has(String(h.bill_id)));
  if (missingHeaders.length <= 150) {
    // Fetch live bill details in paced batches of 4 when count is bounded (single project or single month)
    for (let i = 0; i < missingHeaders.length; i += 4) {
      const batch = missingHeaders.slice(i, i + 4);
      await Promise.all(
        batch.map(async (h) => {
          try {
            const r = await zohoReportGet(`/bills/${encodeURIComponent(h.bill_id)}`);
            if (r?.bill) cachedDetailById.set(String(h.bill_id), r.bill);
          } catch {
            // keep header fallback
          }
        })
      );
      if (i + 4 < missingHeaders.length) await sleep(150);
    }
  }

  const detailedBills = headers.map((h) => {
    const det = cachedDetailById.get(String(h.bill_id));
    return det ? { ...h, ...det } : h;
  });

  // Load BOQ project mappings so "all" scope resolves mapped BOQ project names cleanly
  const mapRowsRes = await query(
    `SELECT m.ref_id AS zoho_project_id, m.project_id AS boq_project_id, p.name AS boq_project_name
       FROM zoho_bill_project_map m
       JOIN boq_projects p ON p.id = m.project_id
      WHERE m.map_type = 'zoho_project'`
  );
  const mappedZohoToBoq = new Map<string, { boqProjectId: string; boqProjectName: string }>();
  for (const r of mapRowsRes.rows) {
    mappedZohoToBoq.set(String(r.zoho_project_id), {
      boqProjectId: String(r.boq_project_id),
      boqProjectName: String(r.boq_project_name || ""),
    });
  }

  // Load BOQ Purchase Orders (for mapped project + any Zoho PO ID or PO number referenced by these bills) — strictly SELECT only
  const allZohoPoIds = Array.from(
    new Set(
      detailedBills
        .flatMap((b: any) => [
          ...(Array.isArray(b.purchaseorder_ids) ? b.purchaseorder_ids : []),
          ...(b.purchaseorder_id ? [b.purchaseorder_id] : []),
        ])
        .map(String)
        .filter(Boolean)
    )
  );
  const allRefPoNumbers = Array.from(
    new Set(
      detailedBills
        .map((b: any) => String(b.purchaseorder_number || b.reference_number || "").trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const poWhere: string[] = [];
  const poParams: any[] = [];
  if (mapping) {
    poParams.push(mapping.boqProjectId);
    poWhere.push(`project_id = $${poParams.length}`);
  }
  if (allZohoPoIds.length > 0) {
    poParams.push(allZohoPoIds);
    poWhere.push(`zoho_purchase_order_id = ANY($${poParams.length})`);
  }
  if (allRefPoNumbers.length > 0) {
    poParams.push(allRefPoNumbers);
    poWhere.push(`LOWER(po_number) = ANY($${poParams.length})`);
  }

  const poRows =
    poWhere.length > 0
      ? (
          await query(
            `SELECT id::text AS po_id, po_number, project_id, vendor_name, subtotal, tax, total, status, zoho_purchase_order_id
               FROM purchase_orders
              WHERE status <> 'revised' AND (${poWhere.join(" OR ")})
              ORDER BY po_date DESC NULLS LAST, created_at DESC`,
            poParams
          )
        ).rows
      : [];

  const poByZohoId = new Map<string, any>();
  const poByNumber = new Map<string, any>();
  const projectPos: any[] = [];
  for (const row of poRows) {
    const poObj = {
      poId: String(row.po_id),
      poNumber: String(row.po_number || ""),
      projectId: String(row.project_id || ""),
      vendorName: String(row.vendor_name || ""),
      subtotal: round2(num(row.subtotal)),
      tax: round2(num(row.tax)),
      total: round2(num(row.total)),
      status: String(row.status || ""),
      zohoPurchaseOrderId: row.zoho_purchase_order_id ? String(row.zoho_purchase_order_id) : null,
    };
    if (mapping && poObj.projectId === mapping.boqProjectId) projectPos.push(poObj);
    if (poObj.zohoPurchaseOrderId) poByZohoId.set(poObj.zohoPurchaseOrderId, poObj);
    if (poObj.poNumber) poByNumber.set(poObj.poNumber.trim().toLowerCase(), poObj);
  }

  const cumPoBilled = new Map<string, number>();
  const billDraftLinks = detailedBills.map((b: any) => {
    const zPoIds = Array.from(
      new Set(
        [
          ...(Array.isArray(b.purchaseorder_ids) ? b.purchaseorder_ids : []),
          ...(b.purchaseorder_id ? [b.purchaseorder_id] : []),
        ]
          .map(String)
          .filter(Boolean)
      )
    );
    const linkedMap = new Map<string, any>();
    for (const zid of zPoIds) {
      const hit = poByZohoId.get(zid);
      if (hit) linkedMap.set(hit.poId, hit);
    }
    if (linkedMap.size === 0) {
      const refNum = String(b.purchaseorder_number || b.reference_number || "").trim().toLowerCase();
      if (refNum && poByNumber.has(refNum)) {
        const hit = poByNumber.get(refNum);
        linkedMap.set(hit.poId, hit);
      }
    }
    const linkedPos = Array.from(linkedMap.values());
    const status = String(b.status || "").toLowerCase();
    const total = round2(num(b.total));
    if (!["draft", "void"].includes(status)) {
      for (const p of linkedPos) {
        cumPoBilled.set(p.poId, round2((cumPoBilled.get(p.poId) || 0) + total));
      }
    }
    return { b, zPoIds, linkedPos, status, total };
  });

  const bills = billDraftLinks.map(({ b, zPoIds, linkedPos, status, total }) => {
    const docs: any[] = Array.isArray(b.documents) ? b.documents : [];
    const hasAttachment = docs.length > 0 || Boolean(b.attachment_name) || Boolean(b.has_attachment);
    const linkedPoTotal =
      linkedPos.length > 0 ? round2(linkedPos.reduce((s, p) => s + num(p.total), 0)) : null;
    const poVariance = linkedPoTotal !== null ? round2(total - linkedPoTotal) : null;
    const anyPoCumOver = linkedPos.some((p) => (cumPoBilled.get(p.poId) || 0) > num(p.total) + 1);
    let poMatchStatus: "exact_match" | "within_po" | "over_billed" | "no_po_linked" = "no_po_linked";
    if (linkedPoTotal !== null) {
      if (total > linkedPoTotal + 1 || anyPoCumOver) {
        poMatchStatus = "over_billed";
      } else if (Math.abs(total - linkedPoTotal) <= 1) {
        poMatchStatus = "exact_match";
      } else {
        poMatchStatus = "within_po";
      }
    }
    const lineItems = Array.isArray(b.line_items) ? b.line_items : [];
    const firstLiProjectId = lineItems.find((li: any) => li?.project_id)?.project_id;
    const zProjId = String(b.project_id || firstLiProjectId || "");
    const boqMapHit = zProjId ? mappedZohoToBoq.get(zProjId) : undefined;
    const projectLabel =
      mapping?.boqProjectName ||
      boqMapHit?.boqProjectName ||
      String(b.project_name || lineItems.find((li: any) => li?.project_name)?.project_name || "-");

    return {
      billId: String(b.bill_id),
      billNumber: String(b.bill_number || "-"),
      referenceNumber: String(b.reference_number || ""),
      vendorId: String(b.vendor_id || ""),
      vendorName: String(b.vendor_name || "-"),
      vendorGstin: String(b.gst_no || ""),
      billDate: String(b.date || ""),
      dueDate: String(b.due_date || ""),
      status,
      projectName: projectLabel,
      zohoProjectId: zProjId,
      subTotal: round2(num(b.sub_total ?? b.total)),
      taxTotal: round2(num(b.tax_total)),
      total,
      balance: round2(num(b.balance)),
      hasAttachment,
      attachmentCount: docs.length || (hasAttachment ? 1 : 0),
      attachmentNames: docs.length > 0 ? docs.map((d) => d.file_name) : b.attachment_name ? [b.attachment_name] : [],
      documents: docs.map((d) => ({
        documentId: String(d.document_id),
        fileName: String(d.file_name || "attachment"),
        fileType: String(d.file_type || ""),
        fileSize: num(d.file_size),
      })),
      zohoPurchaseOrderIds: zPoIds,
      linkedPos: linkedPos.map((p) => ({
        poId: p.poId,
        poNumber: p.poNumber,
        total: p.total,
        status: p.status,
      })),
      linkedPoTotal,
      poVariance,
      poMatchStatus,
    };
  });

  const withAttachments = bills.filter((b) => b.hasAttachment);
  const missingAttachments = bills.filter((b) => !b.hasAttachment);
  const overBilledCount = bills.filter((b) => b.poMatchStatus === "over_billed").length;
  const noPoLinkedCount = bills.filter((b) => b.poMatchStatus === "no_po_linked").length;
  const matchedPoCount = bills.filter((b) => b.poMatchStatus === "exact_match" || b.poMatchStatus === "within_po").length;

  const result = {
    scope: args.scope,
    period: resolvedPeriod,
    mapping,
    projectPos,
    summary: {
      totalBillsFound: bills.length,
      billsWithAttachments: withAttachments.length,
      billsWithoutAttachments: missingAttachments.length,
      totalBilledAmount: round2(bills.filter((b) => !["draft", "void"].includes(b.status)).reduce((s, b) => s + b.total, 0)),
      overBilledCount,
      noPoLinkedCount,
      matchedPoCount,
    },
    bills,
    missingAttachments,
  };

  periodBillsCache.set(cacheKey, { expiresAt: Date.now() + 90_000, data: result });
  return result;
}

export async function listMappedProjectBills(boqProjectId: string) {
  return listBillsWithAttachmentsAndPos({ scope: "project", boqProjectId });
}

export function buildPeriodBillsReportTable(listing: any) {
  const scopeLabel =
    listing.mapping?.boqProjectName || "All Organization Projects (Zoho Books)";
  const periodText = listing.period ? listing.period.periodLabel : "All Dates";
  return {
    reportKey: "vendor-bills-register",
    title: "Vendor Bills & Attachment Status Register",
    subtitle: `${scopeLabel} | Period: ${periodText}`,
    sourceNote: "Live Zoho Books vendor bills matched with BOQ Purchase Orders (read-only).",
    columns: [
      { header: "Bill #", key: "billNumber", format: "text" as const },
      { header: "Date", key: "billDate", format: "date" as const },
      { header: "Vendor", key: "vendorName", format: "text" as const },
      { header: "GSTIN", key: "vendorGstin", format: "text" as const },
      { header: "Project", key: "projectName", format: "text" as const },
      { header: "Linked PO #", key: "linkedPoNumber", format: "text" as const },
      { header: "PO Total", key: "linkedPoTotal", format: "currency" as const },
      { header: "Taxable", key: "subTotal", format: "currency" as const },
      { header: "Tax", key: "taxTotal", format: "currency" as const },
      { header: "Bill Total", key: "total", format: "currency" as const },
      { header: "PO Variance", key: "poVariance", format: "currency" as const },
      { header: "PO Check", key: "poMatchLabel", format: "text" as const },
      { header: "Status", key: "status", format: "status" as const },
      { header: "Attachment", key: "attachmentLabel", format: "text" as const },
    ],
    rows: (listing.bills || []).map((b: any) => ({
      billNumber: b.billNumber,
      billDate: b.billDate,
      vendorName: b.vendorName,
      vendorGstin: b.vendorGstin || "-",
      projectName: b.projectName || "-",
      linkedPoNumber: (b.linkedPos || []).map((p: any) => p.poNumber).join(", ") || "-",
      linkedPoTotal: b.linkedPoTotal ?? 0,
      subTotal: b.subTotal,
      taxTotal: b.taxTotal,
      total: b.total,
      poVariance: b.poVariance ?? 0,
      poMatchLabel:
        b.poMatchStatus === "over_billed"
          ? "Over-Billed vs PO"
          : b.poMatchStatus === "exact_match"
          ? "Matches PO"
          : b.poMatchStatus === "within_po"
          ? "Within PO"
          : "No PO Linked",
      status: b.status,
      attachmentLabel: b.hasAttachment ? `Attached (${b.attachmentCount})` : "Missing",
    })),
  };
}

export async function prepareBillsZip(args: {
  scope?: "project" | "all";
  boqProjectId?: string;
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
  allDates?: boolean;
  userId: string;
  onlyBillIds?: string[];
  includeReportInZip?: boolean;
}) {
  const effectiveScope = args.scope || (args.boqProjectId ? "project" : "all");
  const listing = await listBillsWithAttachmentsAndPos({
    scope: effectiveScope,
    boqProjectId: args.boqProjectId,
    financialYear: args.financialYear,
    month: args.month,
    fromDate: args.fromDate,
    toDate: args.toDate,
    allDates: args.allDates,
  });
  const targetSet = args.onlyBillIds?.length ? new Set(args.onlyBillIds.map(String)) : null;
  const candidateBills = targetSet
    ? listing.bills.filter((b: any) => targetSet.has(b.billId))
    : listing.bills;

  const withAttachments = candidateBills.filter((b: any) => b.hasAttachment);
  const missingAttachments = candidateBills.filter((b: any) => !b.hasAttachment);

  const zipEntries: ZipEntry[] = [];
  const usedNames = new Map<string, number>();
  const ensureUniqueEntryName = (desired: string) => {
    const key = desired.toLowerCase();
    const count = usedNames.get(key) || 0;
    usedNames.set(key, count + 1);
    if (count === 0) return desired;
    const dot = desired.lastIndexOf(".");
    return dot > 0
      ? `${desired.slice(0, dot)}_dup${count + 1}${desired.slice(dot)}`
      : `${desired}_dup${count + 1}`;
  };

  const downloadedFiles: { billId: string; billNumber: string; vendorName: string; filename: string; sizeBytes: number }[] = [];
  const failedDownloads: { billId: string; billNumber: string; vendorName: string; billDate: string; error: string }[] = [];
  let succeededBills = 0;

  for (const bill of withAttachments) {
    let billHadSuccess = false;
    try {
      let docs = Array.isArray(bill.documents) ? bill.documents : [];
      if (docs.length === 0) {
        await sleep(100);
        const det = await zohoReportGet(`/bills/${encodeURIComponent(bill.billId)}`).catch(() => null);
        const rawDocs: any[] = Array.isArray(det?.bill?.documents) ? det.bill.documents : [];
        docs = rawDocs.map((d) => ({
          documentId: String(d.document_id),
          fileName: String(d.file_name || "attachment"),
          fileType: String(d.file_type || ""),
          fileSize: num(d.file_size),
        }));
      }

      if (docs.length > 0) {
        for (let idx = 0; idx < docs.length; idx++) {
          const doc = docs[idx];
          await sleep(120);
          const bin = await zohoBinaryGet(`/documents/${encodeURIComponent(doc.documentId)}`);
          if (!bin.ok || bin.buffer.length === 0) {
            throw new Error(`Zoho returned HTTP ${bin.status} for document ${doc.fileName}`);
          }
          const ext = resolveAttachmentExt(doc.fileName || bin.filename, bin.contentType);
          const outName = ensureUniqueEntryName(
            formatAttachmentFilename(
              bill.vendorName,
              bill.billNumber,
              bill.billDate,
              ext,
              docs.length > 1 ? idx + 1 : undefined
            )
          );
          zipEntries.push({ name: outName, data: bin.buffer });
          downloadedFiles.push({
            billId: bill.billId,
            billNumber: bill.billNumber,
            vendorName: bill.vendorName,
            filename: outName,
            sizeBytes: bin.buffer.length,
          });
          billHadSuccess = true;
        }
      } else {
        await sleep(120);
        const bin = await zohoBinaryGet(`/bills/${encodeURIComponent(bill.billId)}/attachment`);
        if (!bin.ok || bin.buffer.length === 0) {
          throw new Error(`Zoho returned HTTP ${bin.status} for bill attachment`);
        }
        const ext = resolveAttachmentExt(bill.attachmentNames[0] || bin.filename, bin.contentType);
        const outName = ensureUniqueEntryName(
          formatAttachmentFilename(bill.vendorName, bill.billNumber, bill.billDate, ext)
        );
        zipEntries.push({ name: outName, data: bin.buffer });
        downloadedFiles.push({
          billId: bill.billId,
          billNumber: bill.billNumber,
          vendorName: bill.vendorName,
          filename: outName,
          sizeBytes: bin.buffer.length,
        });
        billHadSuccess = true;
      }
      if (billHadSuccess) succeededBills++;
    } catch (e: any) {
      failedDownloads.push({
        billId: bill.billId,
        billNumber: bill.billNumber,
        vendorName: bill.vendorName,
        billDate: bill.billDate,
        error: e?.message || "Attachment download failed",
      });
    }
  }

  let downloadToken: string | null = null;
  let zipFilename = "";
  let totalDownloadedBytes = downloadedFiles.reduce((s, f) => s + f.sizeBytes, 0);

  const includeReport = Boolean(args.includeReportInZip);
  if (zipEntries.length > 0 || (includeReport && candidateBills.length > 0)) {
    if (includeReport && candidateBills.length > 0) {
      const tbl = buildPeriodBillsReportTable({ ...listing, bills: candidateBills });
      zipEntries.push({ name: `_Vendor_Bills_Register.xlsx`, data: renderGstTableExcelBuffer(tbl) });
      zipEntries.push({ name: `_Vendor_Bills_Register.pdf`, data: renderGstTablePdfBuffer(tbl) });
    }
    const manifestLines = [
      listing.mapping
        ? `BOQ Project: ${listing.mapping.boqProjectName} (Zoho: ${listing.mapping.zohoProjectName})`
        : `Scope: All Organization Projects`,
      listing.period ? `Period: ${listing.period.periodLabel} (${listing.period.fyLabel})` : `Period: All Dates`,
      `Generated: ${new Date().toLocaleString("en-IN")}`,
      `Total Bills Found: ${candidateBills.length}`,
      `Bills With Attachments Downloaded: ${succeededBills} (${downloadedFiles.length} file(s))`,
      `Bills Without Attachments (Missing): ${missingAttachments.length}`,
      `Failed Attachment Downloads: ${failedDownloads.length}`,
      "",
      ...(missingAttachments.length > 0
        ? [
            "--- Bills Without Vendor Attachments ---",
            ...missingAttachments.map(
              (m: any) => `- ${m.billNumber} | ${m.vendorName} | ${m.billDate} | ${m.projectName || "-"} | Rs. ${m.total.toFixed(2)}`
            ),
          ]
        : []),
    ];
    zipEntries.push({ name: "_Manifest_Summary.txt", data: Buffer.from(manifestLines.join("\n"), "utf8") });

    const zipBuf = buildZipBuffer(zipEntries);
    const scopeSlug = listing.mapping
      ? sanitizeFilenamePart(listing.mapping.boqProjectName, "Project")
      : "All_Projects";
    const periodSlug = listing.period
      ? `${listing.period.monthName}_${listing.period.calendarYear}_${listing.period.fromDate}_to_${listing.period.toDate}`
      : new Date().toISOString().slice(0, 10);
    zipFilename = `Vendor_Bills_${scopeSlug}_${periodSlug}.zip`;
    const stored = storeTempZip(zipFilename, zipBuf, args.userId);
    downloadToken = stored.token;
    totalDownloadedBytes = downloadedFiles.reduce((s, f) => s + f.sizeBytes, 0);
  }

  return {
    mapping: listing.mapping,
    period: listing.period,
    summary: {
      totalBillsFound: candidateBills.length,
      billsWithAttachments: withAttachments.length,
      successfullyDownloaded: succeededBills,
      downloadedFilesCount: downloadedFiles.length,
      billsWithoutAttachments: missingAttachments.length,
      failedDownloadsCount: failedDownloads.length,
      totalDownloadedBytes,
    },
    downloadToken,
    zipFilename,
    downloadedFiles,
    missingAttachments,
    failedDownloads,
  };
}

export async function prepareProjectBillsZip(args: {
  boqProjectId: string;
  userId: string;
  onlyBillIds?: string[];
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
  includeReportInZip?: boolean;
}) {
  return prepareBillsZip({ ...args, scope: "project" });
}

export async function fetchZohoBillDocumentPdf(billId: string) {
  const det = await zohoReportGet(`/bills/${encodeURIComponent(billId)}`).catch(() => null);
  const b = det?.bill || {};
  const bin = await zohoBinaryGet(`/bills/${encodeURIComponent(billId)}?accept=pdf`);
  if (!bin.ok || bin.buffer.length === 0) {
    throw new ZohoReportError("PDF_UNAVAILABLE", "Zoho Books could not render this bill as PDF.", 502);
  }
  const filename = formatAttachmentFilename(
    b.vendor_name || "Vendor",
    b.bill_number || billId,
    b.date || "",
    ".pdf"
  );
  return { filename, buffer: bin.buffer };
}

function extractPlainTextFromPdfBuffer(buf: Buffer): string {
  const raw = buf.toString("latin1");
  const chunks: string[] = [];
  const decodePdfTextOps = (src: string) => {
    const matches = src.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([^\]]*)\]\s*TJ/g) || [];
    for (const m of matches) {
      const inner = m.replace(/\]\s*TJ$|\)\s*Tj$/g, "").replace(/^\[|\(/g, "");
      const parenParts = inner.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g);
      if (parenParts) {
        chunks.push(parenParts.map((p) => p.slice(1, -1).replace(/\\([()\\])/g, "$1")).join(" "));
      } else {
        chunks.push(inner.replace(/\\([()\\])/g, "$1"));
      }
    }
  };
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(raw)) !== null) {
    const streamBuf = Buffer.from(match[1], "latin1");
    let decoded = "";
    try {
      decoded = zlib.inflateSync(streamBuf).toString("latin1");
    } catch {
      decoded = match[1];
    }
    decodePdfTextOps(decoded);
  }
  if (chunks.length === 0) decodePdfTextOps(raw);
  return chunks.join(" ").replace(/\s+/g, " ").trim().slice(0, 12000);
}

async function parseVendorAttachmentWithAi(args: {
  buffer: Buffer;
  contentType: string;
  fileName: string;
}) {
  const apiKey = process.env.OPENAI_API_KEY || "";
  const ct = args.contentType.toLowerCase();
  const isPdf = ct.includes("pdf") || args.fileName.toLowerCase().endsWith(".pdf");
  const isImage =
    ct.includes("image/jpeg") ||
    ct.includes("image/jpg") ||
    ct.includes("image/png") ||
    ct.includes("image/webp") ||
    /\.(jpe?g|png|webp)$/i.test(args.fileName);

  const pdfTextFallback = isPdf ? extractPlainTextFromPdfBuffer(args.buffer) : "";
  if (!apiKey) {
    return {
      extractionMethod: pdfTextFallback ? "pdf_text_fallback" : "unavailable",
      extracted: null as any,
      rawTextSnippet: pdfTextFallback.slice(0, 800),
      note: "OPENAI_API_KEY is not configured; automatic visual/PDF invoice field extraction requires an OpenAI API key.",
    };
  }
  if (args.buffer.length > 15 * 1024 * 1024) {
    return {
      extractionMethod: "skipped_too_large",
      extracted: null as any,
      rawTextSnippet: "",
      note: "Attachment exceeds 15 MB inspection limit. Download the attachment manually to inspect.",
    };
  }

  const promptText =
    "Extract exact invoice details from this vendor bill/invoice document. Return ONLY valid JSON with keys: " +
    `{ "invoiceNumber": string, "invoiceDate": string, "vendorName": string, "vendorGstin": string, ` +
    `"subtotal": number, "taxTotal": number, "grandTotal": number, "confidence": "high"|"medium"|"low", ` +
    `"lineItems": [{ "name": string, "qty": number, "rate": number, "amount": number }] }. ` +
    "Use 0 for missing numeric amounts and \"\" for missing strings. Never invent numbers not visible in the document.";

  const mime = isPdf
    ? "application/pdf"
    : ct.includes("png")
    ? "image/png"
    : ct.includes("webp")
    ? "image/webp"
    : "image/jpeg";
  const dataUri = `data:${mime};base64,${args.buffer.toString("base64")}`;

  const contentParts: any[] = [{ type: "text", text: promptText }];
  if (isImage) {
    contentParts.push({ type: "image_url", image_url: { url: dataUri } });
  } else if (isPdf) {
    contentParts.push({
      type: "file",
      file: { filename: args.fileName || "vendor_bill.pdf", file_data: dataUri },
    });
  } else {
    return {
      extractionMethod: "unsupported_format",
      extracted: null as any,
      rawTextSnippet: "",
      note: `Unsupported attachment format (${args.contentType}). Only PDF and JPEG/PNG/WebP images can be scanned automatically.`,
    };
  }

  let parsedJson: any = null;
  let method = isPdf ? "openai_pdf" : "openai_vision";
  let lastErr = "";

  try {
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: contentParts }],
      }),
    });
    const j: any = await resp.json().catch(() => ({}));
    if (resp.ok) {
      const txt = j?.choices?.[0]?.message?.content || "{}";
      parsedJson = JSON.parse(txt);
    } else {
      lastErr = j?.error?.message || `OpenAI HTTP ${resp.status}`;
    }
  } catch (e: any) {
    lastErr = e?.message || "OpenAI call failed";
  }

  // Fallback to extracted PDF text if Chat Completions PDF file block was rejected on this account
  if (!parsedJson && isPdf && pdfTextFallback.length > 30) {
    try {
      method = "openai_pdf_text_fallback";
      const resp2 = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "user", content: `${promptText}\n\nPDF EXTRACTED TEXT:\n${pdfTextFallback}` },
          ],
        }),
      });
      const j2: any = await resp2.json().catch(() => ({}));
      if (resp2.ok) {
        parsedJson = JSON.parse(j2?.choices?.[0]?.message?.content || "{}");
        lastErr = "";
      }
    } catch {
      // keep earlier error
    }
  }

  return {
    extractionMethod: parsedJson ? method : "failed",
    extracted: parsedJson,
    rawTextSnippet: pdfTextFallback.slice(0, 600),
    note: parsedJson
      ? undefined
      : lastErr || "Could not extract text/numbers from this attachment. Download and verify visually.",
  };
}

export async function checkBillAttachmentAgainstPo(args: {
  billId: string;
  boqProjectId?: string;
  poId?: string;
}) {
  const det = await zohoReportGet(`/bills/${encodeURIComponent(args.billId)}`);
  const b = det?.bill;
  if (!b) throw new ZohoReportError("NOT_FOUND", "Zoho bill not found.", 404);

  const zohoPoIds = Array.from(
    new Set(
      [
        ...(Array.isArray(b.purchaseorder_ids) ? b.purchaseorder_ids : []),
        ...(b.purchaseorder_id ? [b.purchaseorder_id] : []),
      ]
        .map(String)
        .filter(Boolean)
    )
  );

  // Locate target BOQ PO (explicit poId -> Zoho PO link -> PO number match)
  let poRow: any = null;
  if (args.poId) {
    const r = await query(
      `SELECT id::text AS po_id, po_number, project_id, vendor_name, subtotal, tax, total, status, po_date, zoho_purchase_order_id
         FROM purchase_orders WHERE id::text = $1 LIMIT 1`,
      [args.poId]
    );
    poRow = r.rows[0] || null;
  } else if (zohoPoIds.length > 0) {
    const r = await query(
      `SELECT id::text AS po_id, po_number, project_id, vendor_name, subtotal, tax, total, status, po_date, zoho_purchase_order_id
         FROM purchase_orders WHERE status <> 'revised' AND zoho_purchase_order_id = ANY($1)
         ORDER BY po_date DESC NULLS LAST LIMIT 1`,
      [zohoPoIds]
    );
    poRow = r.rows[0] || null;
  }
  if (!poRow) {
    const refPo = String(b.purchaseorder_number || b.reference_number || "").trim();
    if (refPo) {
      const r = await query(
        `SELECT id::text AS po_id, po_number, project_id, vendor_name, subtotal, tax, total, status, po_date, zoho_purchase_order_id
           FROM purchase_orders WHERE status <> 'revised' AND LOWER(po_number) = LOWER($1) LIMIT 1`,
        [refPo]
      );
      poRow = r.rows[0] || null;
    }
  }

  let poItems: any[] = [];
  if (poRow) {
    const ir = await query(
      `SELECT item, description, unit, qty, rate, amount FROM purchase_order_items WHERE po_id::text = $1 ORDER BY created_at ASC`,
      [poRow.po_id]
    );
    poItems = ir.rows.map((it: any) => ({
      name: String(it.item || it.description || "-"),
      unit: String(it.unit || ""),
      qty: num(it.qty),
      rate: round2(num(it.rate)),
      amount: round2(num(it.amount)),
    }));
  }

  const docs: any[] = Array.isArray(b.documents) ? b.documents : [];
  let attachmentInfo: {
    fileName: string;
    contentType: string;
    sizeBytes: number;
    extractionMethod: string;
    extracted: any;
    note?: string;
  } | null = null;

  if (docs.length > 0 || b.attachment_name || b.has_attachment) {
    const bin =
      docs.length > 0
        ? await zohoBinaryGet(`/documents/${encodeURIComponent(docs[0].document_id)}`)
        : await zohoBinaryGet(`/bills/${encodeURIComponent(args.billId)}/attachment`);
    const fileName = docs[0]?.file_name || b.attachment_name || bin.filename || "attachment";
    if (bin.ok && bin.buffer.length > 0) {
      const scan = await parseVendorAttachmentWithAi({
        buffer: bin.buffer,
        contentType: bin.contentType,
        fileName,
      });
      attachmentInfo = {
        fileName,
        contentType: bin.contentType,
        sizeBytes: bin.buffer.length,
        extractionMethod: scan.extractionMethod,
        extracted: scan.extracted,
        note: scan.note,
      };
    } else {
      attachmentInfo = {
        fileName,
        contentType: bin.contentType,
        sizeBytes: 0,
        extractionMethod: "download_failed",
        extracted: null,
        note: `Could not download attachment from Zoho (HTTP ${bin.status}).`,
      };
    }
  }

  const zohoBill = {
    billId: String(b.bill_id),
    billNumber: String(b.bill_number || "-"),
    billDate: String(b.date || ""),
    vendorName: String(b.vendor_name || "-"),
    vendorGstin: String(b.gst_no || ""),
    subTotal: round2(num(b.sub_total ?? b.total)),
    taxTotal: round2(num(b.tax_total)),
    total: round2(num(b.total)),
    status: String(b.status || "").toLowerCase(),
    lineItems: (Array.isArray(b.line_items) ? b.line_items : []).map((li: any) => ({
      name: String(li.name || li.description || "-"),
      qty: num(li.quantity),
      rate: round2(num(li.rate)),
      amount: round2(num(li.item_total)),
    })),
  };

  const poData = poRow
    ? {
        poId: String(poRow.po_id),
        poNumber: String(poRow.po_number),
        vendorName: String(poRow.vendor_name || "-"),
        subtotal: round2(num(poRow.subtotal)),
        tax: round2(num(poRow.tax)),
        total: round2(num(poRow.total)),
        status: String(poRow.status || ""),
        lineItems: poItems,
      }
    : null;

  const att = attachmentInfo?.extracted || null;
  const checks: { field: string; status: "match" | "warning" | "mismatch" | "info"; detail: string }[] = [];

  if (!poData) {
    checks.push({
      field: "BOQ PO Link",
      status: "warning",
      detail: "No BOQ PO is linked to this Zoho Bill yet. Select a PO from the dropdown below to compare.",
    });
  } else {
    const diffZohoPo = round2(zohoBill.total - poData.total);
    if (Math.abs(diffZohoPo) <= 1) {
      checks.push({
        field: "Zoho Bill vs PO Total",
        status: "match",
        detail: `Zoho Bill (Rs. ${zohoBill.total.toFixed(2)}) matches PO ${poData.poNumber} (Rs. ${poData.total.toFixed(2)}).`,
      });
    } else if (diffZohoPo > 1) {
      checks.push({
        field: "Zoho Bill vs PO Total",
        status: "mismatch",
        detail: `Zoho Bill (Rs. ${zohoBill.total.toFixed(2)}) exceeds PO ${poData.poNumber} (Rs. ${poData.total.toFixed(2)}) by Rs. ${diffZohoPo.toFixed(2)}.`,
      });
    } else {
      checks.push({
        field: "Zoho Bill vs PO Total",
        status: "info",
        detail: `Zoho Bill (Rs. ${zohoBill.total.toFixed(2)}) is Rs. ${Math.abs(diffZohoPo).toFixed(2)} less than PO ${poData.poNumber} (partial bill / lower qty).`,
      });
    }
  }

  if (!attachmentInfo) {
    checks.push({
      field: "Vendor Attachment",
      status: "warning",
      detail: "No vendor invoice file is attached to this bill in Zoho Books.",
    });
  } else if (!att) {
    checks.push({
      field: "Attachment Scan",
      status: "warning",
      detail: attachmentInfo.note || "Could not scan attachment contents automatically.",
    });
  } else {
    const attTotal = round2(num(att.grandTotal));
    const diffAttZoho = round2(attTotal - zohoBill.total);
    if (attTotal > 0) {
      checks.push({
        field: "Attachment vs Zoho Entry",
        status: Math.abs(diffAttZoho) <= 2 ? "match" : "mismatch",
        detail:
          Math.abs(diffAttZoho) <= 2
            ? `Uploaded file total (Rs. ${attTotal.toFixed(2)}) matches Zoho bill total (Rs. ${zohoBill.total.toFixed(2)}).`
            : `Uploaded file shows Rs. ${attTotal.toFixed(2)}, while Zoho entry is Rs. ${zohoBill.total.toFixed(2)} (difference Rs. ${diffAttZoho.toFixed(2)}).`,
      });
    }
    if (poData && attTotal > 0) {
      const diffAttPo = round2(attTotal - poData.total);
      checks.push({
        field: "Attachment vs BOQ PO",
        status: Math.abs(diffAttPo) <= 2 ? "match" : diffAttPo > 2 ? "mismatch" : "info",
        detail:
          Math.abs(diffAttPo) <= 2
            ? `Uploaded file total (Rs. ${attTotal.toFixed(2)}) matches PO ${poData.poNumber} total (Rs. ${poData.total.toFixed(2)}).`
            : diffAttPo > 2
            ? `Uploaded vendor invoice (Rs. ${attTotal.toFixed(2)}) exceeds PO ${poData.poNumber} (Rs. ${poData.total.toFixed(2)}) by Rs. ${diffAttPo.toFixed(2)}.`
            : `Uploaded vendor invoice (Rs. ${attTotal.toFixed(2)}) is Rs. ${Math.abs(diffAttPo).toFixed(2)} below PO ${poData.poNumber}.`,
      });
    }
  }

  return {
    zohoBill,
    po: poData,
    attachment: attachmentInfo,
    checks,
    disclaimer:
      "Read-only automated comparison for verification only. Always visually confirm the downloaded original invoice before approving payment.",
  };
}

// ---------------------------------------------------------------------------
// 3. MONTHLY GST REPORTS MODULE (Indian FY April–March)
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function resolveIndianGstPeriod(args: {
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
}) {
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const curY = nowIst.getUTCFullYear();
  const curM = nowIst.getUTCMonth() + 1;
  const defaultFyStart = curM >= 4 ? curY : curY - 1;

  const fyStr =
    args.financialYear && /^\d{4}-\d{4}$/.test(args.financialYear)
      ? args.financialYear
      : `${defaultFyStart}-${defaultFyStart + 1}`;
  const fyStartYear = Number(fyStr.slice(0, 4));
  const monthNum = Math.min(12, Math.max(1, Number(args.month) || curM));
  // In Indian FY (Apr..Mar), months 4..12 belong to fyStartYear; months 1..3 belong to fyStartYear + 1
  const calendarYear = monthNum >= 4 ? fyStartYear : fyStartYear + 1;
  const lastDay = new Date(Date.UTC(calendarYear, monthNum, 0)).getUTCDate();
  const mPad = String(monthNum).padStart(2, "0");

  const defaultFrom = `${calendarYear}-${mPad}-01`;
  const defaultTo = `${calendarYear}-${mPad}-${String(lastDay).padStart(2, "0")}`;

  const fromDate =
    args.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(args.fromDate) ? args.fromDate : defaultFrom;
  const toDate =
    args.toDate && /^\d{4}-\d{2}-\d{2}$/.test(args.toDate) ? args.toDate : defaultTo;

  const monthName = MONTH_NAMES[monthNum - 1] || mPad;
  const fyShort = `${fyStartYear}-${String(fyStartYear + 1).slice(2)}`;

  return {
    financialYear: fyStr,
    fyLabel: `FY ${fyShort}`,
    month: monthNum,
    monthName,
    calendarYear,
    periodLabel: `${monthName} ${calendarYear} (${fromDate} to ${toDate})`,
    fromDate: fromDate <= toDate ? fromDate : toDate,
    toDate: fromDate <= toDate ? toDate : fromDate,
  };
}

function splitGstTaxes(taxes: any[] = [], lineItems: any[] = []) {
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
  if (Array.isArray(taxes) && taxes.length > 0) consume(taxes);
  else if (Array.isArray(lineItems)) {
    for (const li of lineItems) if (Array.isArray(li?.line_item_taxes)) consume(li.line_item_taxes);
  }
  return { cgst, sgst, igst, cess };
}

const gstPeriodCache = new Map<string, { expiresAt: number; fetchedAt: string; data: any }>();

async function loadMonthlyGstBaseData(
  period: ReturnType<typeof resolveIndianGstPeriod>,
  refresh = false
) {
  const scope = String(getCurrentZohoOrgId() ?? ZOHO_BOOKS_ORGANIZATION_ID ?? "global");
  const cacheKey = `${scope}:${period.fromDate}:${period.toDate}`;
  if (!refresh) {
    const hit = gstPeriodCache.get(cacheKey);
    if (hit && Date.now() < hit.expiresAt) {
      return { ...hit.data, fetchedAt: hit.fetchedAt, cached: true };
    }
  }

  const qs = `from_date=${period.fromDate}&to_date=${period.toDate}`;
  const [invHeaders, cnHeaders, billHeaders, vcHeaders, customers, glRes] = await Promise.all([
    fetchAllZohoPaged(`/invoices?date_start=${period.fromDate}&date_end=${period.toDate}&sort_column=date&sort_order=D`, "invoices", 15),
    fetchAllZohoPaged(`/creditnotes?date_start=${period.fromDate}&date_end=${period.toDate}`, "creditnotes", 10).catch(() => []),
    fetchAllZohoPaged(`/bills?date_start=${period.fromDate}&date_end=${period.toDate}&sort_column=date&sort_order=D`, "bills", 15),
    fetchAllZohoPaged(`/vendorcredits?date_start=${period.fromDate}&date_end=${period.toDate}`, "vendor_credits", 10).catch(() => []),
    fetchAllZohoPaged(`/contacts?contact_type=customer`, "contacts", 10).catch(() => []),
    zohoReportGet(`/reports/generalledger?${qs}`).catch(() => ({ generalledger: [] })),
  ]);

  const validInvHeaders = invHeaders.filter((i: any) => !["draft", "void"].includes(String(i.status || "").toLowerCase()));
  const validCnHeaders = cnHeaders.filter((c: any) => !["draft", "void"].includes(String(c.status || "").toLowerCase()));
  const validBillHeaders = billHeaders.filter((b: any) => !["draft", "void"].includes(String(b.status || "").toLowerCase()));
  const validVcHeaders = vcHeaders.filter((v: any) => !["draft", "void"].includes(String(v.status || "").toLowerCase()));

  const custGstinMap = new Map<string, string>();
  for (const c of customers) {
    if (c?.contact_id && c?.gst_no) custGstinMap.set(String(c.contact_id), String(c.gst_no));
  }

  // Reuse local zoho_bills.raw where last_modified_time matches to reduce Zoho API calls
  const localBillRaw = new Map<string, any>();
  if (validBillHeaders.length > 0 && getCurrentZohoOrgId() === null) {
    const lr = await query(
      `SELECT zoho_bill_id, zoho_last_modified, raw FROM zoho_bills WHERE zoho_bill_id = ANY($1::text[]) AND raw IS NOT NULL`,
      [validBillHeaders.map((b: any) => String(b.bill_id))]
    ).catch(() => ({ rows: [] }));
    for (const r of lr.rows) {
      localBillRaw.set(String(r.zoho_bill_id), {
        mod: r.zoho_last_modified,
        raw: typeof r.raw === "string" ? JSON.parse(r.raw) : r.raw,
      });
    }
  }

  const fetchDetails = async (headers: any[], prefix: string, idKey: string, payloadKey: string, limit = 150) => {
    const out: any[] = [];
    const slice = headers.slice(0, limit);
    for (let i = 0; i < slice.length; i += 4) {
      const batch = slice.slice(i, i + 4);
      const resArr = await Promise.all(
        batch.map(async (h) => {
          if (payloadKey === "bill") {
            const hit = localBillRaw.get(String(h[idKey]));
            if (hit && hit.mod && hit.mod === h.last_modified_time && hit.raw) return hit.raw;
          }
          const r = await zohoReportGet(`${prefix}/${encodeURIComponent(h[idKey])}`).catch(() => null);
          return r?.[payloadKey] || null;
        })
      );
      for (const item of resArr) if (item) out.push(item);
      if (i + 4 < slice.length) await sleep(150);
    }
    return { items: out, truncated: headers.length > limit, totalCount: headers.length };
  };

  const [invDet, cnDet, billDet, vcDet] = await Promise.all([
    fetchDetails(validInvHeaders, "/invoices", "invoice_id", "invoice", 150),
    fetchDetails(validCnHeaders, "/creditnotes", "creditnote_id", "creditnote", 80),
    fetchDetails(validBillHeaders, "/bills", "bill_id", "bill", 150),
    fetchDetails(validVcHeaders, "/vendorcredits", "vendor_credit_id", "vendor_credit", 80),
  ]);

  const invoices = invDet.items.map((inv: any) => {
    const split = splitGstTaxes(inv.taxes, inv.line_items);
    const gstin = String(inv.gst_no || custGstinMap.get(String(inv.customer_id || "")) || "").trim();
    const hsns = Array.from(
      new Set((inv.line_items || []).map((l: any) => String(l.hsn_or_sac || "").trim()).filter(Boolean))
    ).join(", ");
    return {
      id: String(inv.invoice_id),
      invoiceNumber: inv.invoice_number || "-",
      date: inv.date || "",
      customerName: inv.customer_name || "-",
      gstin: gstin || "Unregistered",
      isB2B: gstin.length === 15,
      placeOfSupply: inv.place_of_supply || "-",
      gstTreatment: inv.gst_treatment || "-",
      hsnSac: hsns || "-",
      taxableAmount: round2(num(inv.sub_total)),
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      cess: split.cess,
      totalGst: round2(split.cgst + split.sgst + split.igst + split.cess || num(inv.tax_total)),
      total: round2(num(inv.total)),
      status: String(inv.status || "").toLowerCase(),
      lineItems: Array.isArray(inv.line_items) ? inv.line_items : [],
    };
  });

  const creditNotes = cnDet.items.map((cn: any) => {
    const split = splitGstTaxes(cn.taxes, cn.line_items);
    const gstin = String(cn.gst_no || custGstinMap.get(String(cn.customer_id || "")) || "").trim();
    return {
      id: String(cn.creditnote_id),
      noteNumber: cn.creditnote_number || "-",
      date: cn.date || "",
      customerName: cn.customer_name || "-",
      gstin: gstin || "Unregistered",
      placeOfSupply: cn.place_of_supply || "-",
      taxableAmount: round2(num(cn.sub_total)),
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      cess: split.cess,
      totalGst: round2(split.cgst + split.sgst + split.igst + split.cess || num(cn.tax_total)),
      total: round2(num(cn.total)),
      status: String(cn.status || "").toLowerCase(),
    };
  });

  const bills = billDet.items.map((b: any) => {
    const split = splitGstTaxes(b.taxes, b.line_items);
    const gstin = String(b.gst_no || "").trim();
    const hsns = Array.from(
      new Set((b.line_items || []).map((l: any) => String(l.hsn_or_sac || "").trim()).filter(Boolean))
    ).join(", ");
    const totalTax = round2(split.cgst + split.sgst + split.igst + split.cess || num(b.tax_total));
    const hasValidGstin = gstin.length === 15;
    const isRcm = Boolean(b.is_reverse_charge_applied);
    const gstTreatment = String(b.gst_treatment || "");
    let itcCategory: "Eligible ITC" | "Incomplete GST Info" | "Non-GST / Ineligible" = "Non-GST / Ineligible";
    let itcIssue = "";
    if (totalTax > 0) {
      if (hasValidGstin) {
        itcCategory = "Eligible ITC";
      } else {
        itcCategory = "Incomplete GST Info";
        itcIssue = "GST charged on bill but Vendor GSTIN is missing/invalid";
      }
    } else if (hasValidGstin && gstTreatment === "business_gst") {
      itcIssue = "0% / Exempt supply from GST-registered vendor";
    }
    return {
      id: String(b.bill_id),
      billNumber: b.bill_number || "-",
      vendorInvoiceNumber: b.reference_number || "-",
      date: b.date || "",
      dueDate: b.due_date || "",
      vendorId: String(b.vendor_id || ""),
      vendorName: b.vendor_name || "-",
      vendorGstin: gstin || "Missing / Unregistered",
      hasValidGstin,
      placeOfSupply: b.source_of_supply || "-",
      gstTreatment: gstTreatment || "-",
      isReverseCharge: isRcm,
      hsnSac: hsns || "-",
      taxableAmount: round2(num(b.sub_total)),
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      cess: split.cess,
      totalGst: totalTax,
      total: round2(num(b.total)),
      paidAmount: round2(Math.max(num(b.total) - num(b.balance), 0)),
      balance: round2(num(b.balance)),
      paymentStatus: String(b.status || "").toLowerCase(),
      itcCategory,
      itcIssue,
    };
  });

  const vendorCredits = vcDet.items.map((vc: any) => {
    const split = splitGstTaxes(vc.taxes, vc.line_items);
    return {
      id: String(vc.vendor_credit_id),
      creditNumber: vc.vendor_credit_number || "-",
      date: vc.date || "",
      vendorName: vc.vendor_name || "-",
      vendorGstin: String(vc.gst_no || "Missing / Unregistered"),
      taxableAmount: round2(num(vc.sub_total)),
      cgst: split.cgst,
      sgst: split.sgst,
      igst: split.igst,
      cess: split.cess,
      totalGst: round2(split.cgst + split.sgst + split.igst + split.cess || num(vc.tax_total)),
      total: round2(num(vc.total)),
      status: String(vc.status || "").toLowerCase(),
    };
  });

  // Authoritative GL tax balances for the month
  const gl: any[] = Array.isArray(glRes?.generalledger) ? glRes.generalledger : [];
  const glFind = (name: string) => gl.find((a) => String(a.name || "").toLowerCase() === name.toLowerCase());
  const glInput = {
    cgstDebit: round2(num(glFind("Input CGST")?.debit_total)),
    cgstCredit: round2(num(glFind("Input CGST")?.credit_total)),
    sgstDebit: round2(num(glFind("Input SGST")?.debit_total)),
    sgstCredit: round2(num(glFind("Input SGST")?.credit_total)),
    igstDebit: round2(num(glFind("Input IGST")?.debit_total)),
    igstCredit: round2(num(glFind("Input IGST")?.credit_total)),
    cessDebit: round2(num(glFind("Input CESS")?.debit_total)),
    cessCredit: round2(num(glFind("Input CESS")?.credit_total)),
  };
  const glOutput = {
    cgst: round2(num(glFind("Output CGST")?.credit_total) - num(glFind("Output CGST")?.debit_total)),
    sgst: round2(num(glFind("Output SGST")?.credit_total) - num(glFind("Output SGST")?.debit_total)),
    igst: round2(num(glFind("Output IGST")?.credit_total) - num(glFind("Output IGST")?.debit_total)),
    cess: round2(num(glFind("Output CESS")?.credit_total) - num(glFind("Output CESS")?.debit_total)),
  };

  const payload = {
    invoices,
    creditNotes,
    bills,
    vendorCredits,
    glInput,
    glOutput,
    truncatedInvoices: invDet.truncated,
    truncatedBills: billDet.truncated,
    totalInvoicesInPeriod: invDet.totalCount,
    totalBillsInPeriod: billDet.totalCount,
  };

  const fetchedAt = new Date().toISOString();
  gstPeriodCache.set(cacheKey, { expiresAt: Date.now() + 90_000, fetchedAt, data: payload });
  return { ...payload, fetchedAt, cached: false };
}

export interface GstReportTable {
  reportKey: string;
  title: string;
  subtitle: string;
  sourceNote: string;
  columns: { header: string; key: string; format?: "currency" | "number" | "date" | "text" | "status" }[];
  rows: any[];
  summary?: Record<string, any>;
}

export async function buildMonthlyGstSuite(
  args: { financialYear?: string; month?: number | string; fromDate?: string; toDate?: string },
  refresh = false
) {
  const period = resolveIndianGstPeriod(args);
  const base = await loadMonthlyGstBaseData(period, refresh);

  const sumBy = (arr: any[], k: string) => round2(arr.reduce((s, r) => s + num(r[k]), 0));

  // Totals across valid vendor bills
  const billTaxable = sumBy(base.bills, "taxableAmount");
  const billCgst = sumBy(base.bills, "cgst");
  const billSgst = sumBy(base.bills, "sgst");
  const billIgst = sumBy(base.bills, "igst");
  const billCess = sumBy(base.bills, "cess");
  const billGstTotal = round2(billCgst + billSgst + billIgst + billCess);

  // Totals across valid outward invoices minus credit notes
  const invTaxable = sumBy(base.invoices, "taxableAmount");
  const cnTaxable = sumBy(base.creditNotes, "taxableAmount");
  const outCgst = round2(sumBy(base.invoices, "cgst") - sumBy(base.creditNotes, "cgst"));
  const outSgst = round2(sumBy(base.invoices, "sgst") - sumBy(base.creditNotes, "sgst"));
  const outIgst = round2(sumBy(base.invoices, "igst") - sumBy(base.creditNotes, "igst"));
  const outCess = round2(sumBy(base.invoices, "cess") - sumBy(base.creditNotes, "cess"));
  const outGstTotal = round2(outCgst + outSgst + outIgst + outCess);

  // A. GSTR-1 Outward Supplies
  const hsnMap = new Map<string, any>();
  for (const inv of base.invoices) {
    for (const li of inv.lineItems) {
      const hsn = String(li.hsn_or_sac || "").trim() || "Unspecified";
      const unit = String(li.unit || "-").trim() || "-";
      const k = `${hsn}||${unit}`;
      const sp = splitGstTaxes([], [li]);
      const taxable = round2(num(li.item_total));
      const cur = hsnMap.get(k) || {
        hsn_sac: hsn,
        description: li.name || "-",
        unit,
        quantity: 0,
        taxableAmount: 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
        cess: 0,
        totalValue: 0,
      };
      cur.quantity = round2(cur.quantity + num(li.quantity));
      cur.taxableAmount = round2(cur.taxableAmount + taxable);
      cur.cgst = round2(cur.cgst + sp.cgst);
      cur.sgst = round2(cur.sgst + sp.sgst);
      cur.igst = round2(cur.igst + sp.igst);
      cur.cess = round2(cur.cess + sp.cess);
      cur.totalValue = round2(cur.totalValue + taxable + sp.cgst + sp.sgst + sp.igst + sp.cess);
      hsnMap.set(k, cur);
    }
  }

  const gstr1Rows = [
    ...base.invoices.map((i: any) => ({
      section: i.isB2B ? "B2B" : "B2C",
      docNumber: i.invoiceNumber,
      docDate: i.date,
      customerName: i.customerName,
      gstin: i.gstin,
      placeOfSupply: i.placeOfSupply,
      hsnSac: i.hsnSac,
      taxableAmount: i.taxableAmount,
      cgst: i.cgst,
      sgst: i.sgst,
      igst: i.igst,
      cess: i.cess,
      total: i.total,
      status: i.status,
    })),
    ...base.creditNotes.map((c: any) => ({
      section: "Credit Note",
      docNumber: c.noteNumber,
      docDate: c.date,
      customerName: c.customerName,
      gstin: c.gstin,
      placeOfSupply: c.placeOfSupply,
      hsnSac: "-",
      taxableAmount: -c.taxableAmount,
      cgst: -c.cgst,
      sgst: -c.sgst,
      igst: -c.igst,
      cess: -c.cess,
      total: -c.total,
      status: c.status,
    })),
  ];

  // B. GSTR-3B Summary
  const zeroRated = base.invoices.filter((i: any) => i.gstTreatment === "overseas" || i.gstTreatment === "sez");
  const nilExempt = base.invoices.filter((i: any) => !zeroRated.includes(i) && i.totalGst === 0);
  const taxableOut = base.invoices.filter((i: any) => !zeroRated.includes(i) && i.totalGst > 0);
  const rcmBills = base.bills.filter((b: any) => b.isReverseCharge);

  const glInNetCgst = round2(base.glInput.cgstDebit - base.glInput.cgstCredit);
  const glInNetSgst = round2(base.glInput.sgstDebit - base.glInput.sgstCredit);
  const glInNetIgst = round2(base.glInput.igstDebit - base.glInput.igstCredit);
  const glInNetCess = round2(base.glInput.cessDebit - base.glInput.cessCredit);

  const gstr3bRows = [
    {
      tableSection: "3.1(a) Outward Taxable Supplies (Net of Credit Notes)",
      taxableAmount: round2(sumBy(taxableOut, "taxableAmount") - cnTaxable),
      igst: outIgst,
      cgst: outCgst,
      sgst: outSgst,
      cess: outCess,
    },
    {
      tableSection: "3.1(b) Outward Taxable Supplies (Zero Rated / SEZ / Export)",
      taxableAmount: sumBy(zeroRated, "taxableAmount"),
      igst: sumBy(zeroRated, "igst"),
      cgst: sumBy(zeroRated, "cgst"),
      sgst: sumBy(zeroRated, "sgst"),
      cess: sumBy(zeroRated, "cess"),
    },
    {
      tableSection: "3.1(c) Other Outward Supplies (Nil Rated / Exempted)",
      taxableAmount: sumBy(nilExempt, "taxableAmount"),
      igst: 0,
      cgst: 0,
      sgst: 0,
      cess: 0,
    },
    {
      tableSection: "3.1(d) Inward Supplies Liable to Reverse Charge (RCM)",
      taxableAmount: sumBy(rcmBills, "taxableAmount"),
      igst: sumBy(rcmBills, "igst"),
      cgst: sumBy(rcmBills, "cgst"),
      sgst: sumBy(rcmBills, "sgst"),
      cess: sumBy(rcmBills, "cess"),
    },
    {
      tableSection: "4(A) Eligible ITC (Input GST Availed per Zoho Ledger)",
      taxableAmount: billTaxable,
      igst: base.glInput.igstDebit,
      cgst: base.glInput.cgstDebit,
      sgst: base.glInput.sgstDebit,
      cess: base.glInput.cessDebit,
    },
    {
      tableSection: "4(B) ITC Reversals / Vendor Credits",
      taxableAmount: sumBy(base.vendorCredits, "taxableAmount"),
      igst: base.glInput.igstCredit,
      cgst: base.glInput.cgstCredit,
      sgst: base.glInput.sgstCredit,
      cess: base.glInput.cessCredit,
    },
    {
      tableSection: "4(C) Net ITC Available (4A - 4B)",
      taxableAmount: round2(billTaxable - sumBy(base.vendorCredits, "taxableAmount")),
      igst: glInNetIgst,
      cgst: glInNetCgst,
      sgst: glInNetSgst,
      cess: glInNetCess,
    },
    {
      tableSection: "6. Net GST Tax Payable / (Excess ITC Credit)",
      taxableAmount: 0,
      igst: round2(base.glOutput.igst - glInNetIgst),
      cgst: round2(base.glOutput.cgst - glInNetCgst),
      sgst: round2(base.glOutput.sgst - glInNetSgst),
      cess: round2(base.glOutput.cess - glInNetCess),
    },
  ];

  // D. Input Tax Credit (ITC) Report
  const eligibleBills = base.bills.filter((b: any) => b.itcCategory === "Eligible ITC");
  const incompleteBills = base.bills.filter((b: any) => b.itcCategory === "Incomplete GST Info");
  const ineligibleBills = base.bills.filter((b: any) => b.itcCategory === "Non-GST / Ineligible");

  const itcRows = base.bills.map((b: any) => ({
    vendorName: b.vendorName,
    vendorGstin: b.vendorGstin,
    billNumber: b.billNumber,
    date: b.date,
    taxableAmount: b.taxableAmount,
    cgst: b.cgst,
    sgst: b.sgst,
    igst: b.igst,
    cess: b.cess,
    totalGst: b.totalGst,
    itcClassification: b.itcCategory,
    issueNote: b.itcIssue || "-",
  }));

  // E. GST Tax Summary
  const gstTaxSummaryRows = [
    {
      component: "CGST",
      taxablePurchases: billTaxable,
      taxableSales: round2(invTaxable - cnTaxable),
      inputTax: base.glInput.cgstDebit,
      inputReversal: base.glInput.cgstCredit,
      netInputTax: glInNetCgst,
      outputTax: base.glOutput.cgst,
      netPayableOrCredit: round2(base.glOutput.cgst - glInNetCgst),
    },
    {
      component: "SGST",
      taxablePurchases: billTaxable,
      taxableSales: round2(invTaxable - cnTaxable),
      inputTax: base.glInput.sgstDebit,
      inputReversal: base.glInput.sgstCredit,
      netInputTax: glInNetSgst,
      outputTax: base.glOutput.sgst,
      netPayableOrCredit: round2(base.glOutput.sgst - glInNetSgst),
    },
    {
      component: "IGST",
      taxablePurchases: billTaxable,
      taxableSales: round2(invTaxable - cnTaxable),
      inputTax: base.glInput.igstDebit,
      inputReversal: base.glInput.igstCredit,
      netInputTax: glInNetIgst,
      outputTax: base.glOutput.igst,
      netPayableOrCredit: round2(base.glOutput.igst - glInNetIgst),
    },
    {
      component: "CESS",
      taxablePurchases: billTaxable,
      taxableSales: round2(invTaxable - cnTaxable),
      inputTax: base.glInput.cessDebit,
      inputReversal: base.glInput.cessCredit,
      netInputTax: glInNetCess,
      outputTax: base.glOutput.cess,
      netPayableOrCredit: round2(base.glOutput.cess - glInNetCess),
    },
    {
      component: "Reverse Charge (Inward RCM)",
      taxablePurchases: sumBy(rcmBills, "taxableAmount"),
      taxableSales: 0,
      inputTax: round2(sumBy(rcmBills, "cgst") + sumBy(rcmBills, "sgst") + sumBy(rcmBills, "igst")),
      inputReversal: 0,
      netInputTax: round2(sumBy(rcmBills, "cgst") + sumBy(rcmBills, "sgst") + sumBy(rcmBills, "igst")),
      outputTax: 0,
      netPayableOrCredit: 0,
    },
  ];

  const warnings: string[] = [];
  if (incompleteBills.length > 0) {
    warnings.push(`${incompleteBills.length} bill(s) have GST tax without a valid 15-digit Vendor GSTIN — verify ITC eligibility before claiming in GSTR-3B.`);
  }
  if (base.truncatedInvoices) {
    warnings.push(`Outward invoices exceeded 150 records (${base.totalInvoicesInPeriod} found); showing first 150.`);
  }
  if (base.truncatedBills) {
    warnings.push(`Vendor bills exceeded 150 records (${base.totalBillsInPeriod} found); showing first 150.`);
  }
  warnings.push("Zoho Books public API does not expose live GSTN GSTR-2B or direct GSTN portal return submission; upload your GSTR-2B JSON/CSV/Excel in the GSTR-2B Reconciliation tab to compare against Zoho Purchase Register.");

  const reports: Record<string, GstReportTable> = {
    gstr1: {
      reportKey: "gstr1",
      title: "GSTR-1 – Outward Supplies (Working Sheet)",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Compiled from Zoho Books Invoices & Credit Notes (excl. Draft & Void). Official GSTR-1 JSON must be exported/filed via Zoho Books GST portal.",
      columns: [
        { header: "Supply Type", key: "section", format: "text" },
        { header: "Doc #", key: "docNumber", format: "text" },
        { header: "Date", key: "docDate", format: "date" },
        { header: "Customer Name", key: "customerName", format: "text" },
        { header: "Customer GSTIN", key: "gstin", format: "text" },
        { header: "POS", key: "placeOfSupply", format: "text" },
        { header: "HSN/SAC", key: "hsnSac", format: "text" },
        { header: "Taxable Value", key: "taxableAmount", format: "currency" },
        { header: "CGST", key: "cgst", format: "currency" },
        { header: "SGST", key: "sgst", format: "currency" },
        { header: "IGST", key: "igst", format: "currency" },
        { header: "Total", key: "total", format: "currency" },
      ],
      rows: gstr1Rows,
      summary: {
        b2bCount: base.invoices.filter((i: any) => i.isB2B).length,
        b2cCount: base.invoices.filter((i: any) => !i.isB2B).length,
        creditNoteCount: base.creditNotes.length,
        hsnSummary: Array.from(hsnMap.values()),
        netTaxableSales: round2(invTaxable - cnTaxable),
        totalOutputGst: outGstTotal,
      },
    },
    gstr3b: {
      reportKey: "gstr3b",
      title: "GSTR-3B – GST Summary (Working Sheet)",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Compiled from Zoho Books General Ledger (Input/Output GST accounts) and outward/inward transactions. Verify in Zoho Books GST Filing before submission.",
      columns: [
        { header: "GSTR-3B Section", key: "tableSection", format: "text" },
        { header: "Taxable Value", key: "taxableAmount", format: "currency" },
        { header: "IGST", key: "igst", format: "currency" },
        { header: "CGST", key: "cgst", format: "currency" },
        { header: "SGST", key: "sgst", format: "currency" },
        { header: "Cess", key: "cess", format: "currency" },
      ],
      rows: gstr3bRows,
    },
    "purchase-register": {
      reportKey: "purchase-register",
      title: "Purchase Register / Vendor Bills Report",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Retrieved from Zoho Books Vendor Bills (excl. Draft & Void).",
      columns: [
        { header: "Vendor Name", key: "vendorName", format: "text" },
        { header: "Vendor GSTIN", key: "vendorGstin", format: "text" },
        { header: "Bill #", key: "billNumber", format: "text" },
        { header: "Bill Date", key: "date", format: "date" },
        { header: "Vendor Inv #", key: "vendorInvoiceNumber", format: "text" },
        { header: "POS", key: "placeOfSupply", format: "text" },
        { header: "HSN/SAC", key: "hsnSac", format: "text" },
        { header: "Taxable", key: "taxableAmount", format: "currency" },
        { header: "CGST", key: "cgst", format: "currency" },
        { header: "SGST", key: "sgst", format: "currency" },
        { header: "IGST", key: "igst", format: "currency" },
        { header: "Total GST", key: "totalGst", format: "currency" },
        { header: "Bill Total", key: "total", format: "currency" },
        { header: "Status", key: "paymentStatus", format: "status" },
      ],
      rows: base.bills,
    },
    "itc-report": {
      reportKey: "itc-report",
      title: "Input Tax Credit (ITC) Report",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Classifies vendor bills into Eligible ITC vs Incomplete GST Info / Non-GST, plus Zoho GL ITC reversals.",
      columns: [
        { header: "Vendor Name", key: "vendorName", format: "text" },
        { header: "Vendor GSTIN", key: "vendorGstin", format: "text" },
        { header: "Bill #", key: "billNumber", format: "text" },
        { header: "Date", key: "date", format: "date" },
        { header: "Taxable", key: "taxableAmount", format: "currency" },
        { header: "CGST", key: "cgst", format: "currency" },
        { header: "SGST", key: "sgst", format: "currency" },
        { header: "IGST", key: "igst", format: "currency" },
        { header: "Total GST", key: "totalGst", format: "currency" },
        { header: "ITC Classification", key: "itcClassification", format: "text" },
        { header: "Audit / Issue Note", key: "issueNote", format: "text" },
      ],
      rows: itcRows,
      summary: {
        eligibleCount: eligibleBills.length,
        eligibleGst: round2(sumBy(eligibleBills, "totalGst")),
        incompleteCount: incompleteBills.length,
        incompleteGst: round2(sumBy(incompleteBills, "totalGst")),
        ineligibleCount: ineligibleBills.length,
        itcReversalGl: round2(base.glInput.cgstCredit + base.glInput.sgstCredit + base.glInput.igstCredit + base.glInput.cessCredit),
      },
    },
    "gst-tax-summary": {
      reportKey: "gst-tax-summary",
      title: "GST Tax Summary",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Reconciles Output GST vs Input ITC from Zoho Books General Ledger across CGST, SGST, IGST, CESS, and Reverse Charge.",
      columns: [
        { header: "Component", key: "component", format: "text" },
        { header: "Taxable Purchases", key: "taxablePurchases", format: "currency" },
        { header: "Taxable Sales", key: "taxableSales", format: "currency" },
        { header: "Input Tax (GL)", key: "inputTax", format: "currency" },
        { header: "ITC Reversal", key: "inputReversal", format: "currency" },
        { header: "Net Input ITC", key: "netInputTax", format: "currency" },
        { header: "Output Tax (GL)", key: "outputTax", format: "currency" },
        { header: "Net Payable / (Credit)", key: "netPayableOrCredit", format: "currency" },
      ],
      rows: gstTaxSummaryRows,
    },
  };

  const dashboard = {
    financialYear: period.fyLabel,
    month: period.monthName,
    calendarYear: period.calendarYear,
    fromDate: period.fromDate,
    toDate: period.toDate,
    periodLabel: period.periodLabel,
    fetchedAt: base.fetchedAt,
    cached: base.cached,
    totalVendorBills: base.bills.length,
    totalPurchaseTaxableValue: billTaxable,
    totalInputCgst: billCgst,
    totalInputSgst: billSgst,
    totalInputIgst: billIgst,
    totalInputGst: billGstTotal,
    totalOutputGst: outGstTotal,
    glInputGstNet: round2(glInNetCgst + glInNetSgst + glInNetIgst + glInNetCess),
    glOutputGstNet: round2(base.glOutput.cgst + base.glOutput.sgst + base.glOutput.igst + base.glOutput.cess),
    warnings,
    reportStatuses: [
      { key: "gstr1", name: "A. GSTR-1 – Outward Supplies", status: "Generated", detail: `${gstr1Rows.length} entries (Working Sheet)` },
      { key: "gstr3b", name: "B. GSTR-3B – GST Summary", status: "Generated", detail: "Compiled from Zoho GL & Bills/Invoices" },
      { key: "purchase-register", name: "C. Purchase Register / Vendor Bills", status: "Available", detail: `${base.bills.length} vendor bills` },
      { key: "itc-report", name: "D. Input Tax Credit (ITC) Report", status: "Generated", detail: `${eligibleBills.length} eligible, ${incompleteBills.length} missing GSTIN` },
      { key: "gst-tax-summary", name: "E. GST Tax Summary", status: "Available", detail: "CGST / SGST / IGST / RCM Ledger Summary" },
      { key: "gstr2b-reconcile", name: "F. GSTR-2B Reconciliation", status: "Not Available", detail: "Requires GSTR-2B file upload (not exposed by Zoho API)" },
    ],
  };

  return { period, dashboard, reports, base };
}

// ---------------------------------------------------------------------------
// GSTR-2B Reconciliation Engine (Explicit User Confirmation Only)
// ---------------------------------------------------------------------------

export interface Gstr2bInputRow {
  gstin: string;
  vendorName?: string;
  invoiceNumber: string;
  invoiceDate: string;
  taxableAmount: number;
  cgst: number;
  sgst: number;
  igst: number;
  cess?: number;
}

const normInv = (s: string) => String(s || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const normGstin = (s: string) => String(s || "").trim().toUpperCase();

export async function reconcileGstr2bAgainstBills(args: {
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
  gstr2bRows: Gstr2bInputRow[];
}) {
  const period = resolveIndianGstPeriod(args);
  const base = await loadMonthlyGstBaseData(period, false);
  const bills = base.bills;

  const usedBillIds = new Set<string>();
  const results: any[] = [];

  for (const r2b of args.gstr2bRows) {
    const g2b = normGstin(r2b.gstin);
    const inv2b = normInv(r2b.invoiceNumber);
    const tax2b = round2(num(r2b.cgst) + num(r2b.sgst) + num(r2b.igst) + num(r2b.cess));

    // Match priority: 1) GSTIN + normalized invoice/bill number, 2) exact GSTIN + close tax/taxable amount
    let matchedBill = bills.find(
      (b: any) =>
        !usedBillIds.has(b.id) &&
        normGstin(b.vendorGstin) === g2b &&
        (normInv(b.vendorInvoiceNumber) === inv2b || normInv(b.billNumber) === inv2b)
    );
    let matchMode = "Exact GSTIN + Invoice #";

    if (!matchedBill) {
      matchedBill = bills.find(
        (b: any) =>
          !usedBillIds.has(b.id) &&
          normGstin(b.vendorGstin) === g2b &&
          Math.abs(b.totalGst - tax2b) <= 1
      );
      if (matchedBill) matchMode = "GSTIN + Tax Amount (Invoice # differs)";
    }

    if (!matchedBill) {
      matchedBill = bills.find(
        (b: any) =>
          !usedBillIds.has(b.id) &&
          inv2b.length >= 3 &&
          (normInv(b.vendorInvoiceNumber) === inv2b || normInv(b.billNumber) === inv2b)
      );
      if (matchedBill) matchMode = "Invoice # only (GSTIN differs)";
    }

    if (!matchedBill) {
      results.push({
        rowKey: `2b-${g2b}-${inv2b}-${results.length}`,
        status: "Missing in Zoho Books",
        matchMode: "No matching Zoho Bill",
        gstr2bGstin: g2b,
        gstr2bVendor: r2b.vendorName || "-",
        gstr2bInvNo: r2b.invoiceNumber,
        gstr2bDate: r2b.invoiceDate,
        gstr2bTaxable: round2(num(r2b.taxableAmount)),
        gstr2bTax: tax2b,
        zohoBillNo: "-",
        zohoVendor: "-",
        zohoGstin: "-",
        zohoDate: "-",
        zohoTaxable: 0,
        zohoTax: 0,
        taxDiff: round2(-tax2b),
        differences: ["Present in GSTR-2B, not recorded in Zoho Books for this period"],
        confirmed: false,
      });
      continue;
    }

    usedBillIds.add(matchedBill.id);
    const diffs: string[] = [];
    if (normGstin(matchedBill.vendorGstin) !== g2b) diffs.push(`GSTIN: Zoho=${matchedBill.vendorGstin} vs 2B=${g2b}`);
    if (normInv(matchedBill.vendorInvoiceNumber) !== inv2b && normInv(matchedBill.billNumber) !== inv2b) {
      diffs.push(`Inv#: Zoho=${matchedBill.vendorInvoiceNumber || matchedBill.billNumber} vs 2B=${r2b.invoiceNumber}`);
    }
    if (r2b.invoiceDate && matchedBill.date && r2b.invoiceDate !== matchedBill.date) {
      diffs.push(`Date: Zoho=${matchedBill.date} vs 2B=${r2b.invoiceDate}`);
    }
    const taxDiff = round2(matchedBill.totalGst - tax2b);
    if (Math.abs(taxDiff) > 1) {
      diffs.push(`Tax: Zoho=Rs.${matchedBill.totalGst} vs 2B=Rs.${tax2b} (Diff Rs.${taxDiff})`);
    }
    const taxableDiff = round2(matchedBill.taxableAmount - num(r2b.taxableAmount));
    if (Math.abs(taxableDiff) > 1) {
      diffs.push(`Taxable: Zoho=Rs.${matchedBill.taxableAmount} vs 2B=Rs.${round2(num(r2b.taxableAmount))}`);
    }

    results.push({
      rowKey: `match-${matchedBill.id}`,
      status: diffs.length === 0 ? "Matched (Pending Confirmation)" : "Mismatch",
      matchMode,
      gstr2bGstin: g2b,
      gstr2bVendor: r2b.vendorName || matchedBill.vendorName,
      gstr2bInvNo: r2b.invoiceNumber,
      gstr2bDate: r2b.invoiceDate,
      gstr2bTaxable: round2(num(r2b.taxableAmount)),
      gstr2bTax: tax2b,
      zohoBillNo: matchedBill.billNumber,
      zohoVendor: matchedBill.vendorName,
      zohoGstin: matchedBill.vendorGstin,
      zohoDate: matchedBill.date,
      zohoTaxable: matchedBill.taxableAmount,
      zohoTax: matchedBill.totalGst,
      taxDiff,
      differences: diffs.length ? diffs : ["Exact match — review & confirm manually"],
      confirmed: false, // Never auto-reconcile
    });
  }

  // Bills in Zoho Books that didn't appear in uploaded GSTR-2B
  for (const b of bills) {
    if (usedBillIds.has(b.id) || b.totalGst <= 0) continue;
    results.push({
      rowKey: `zoho-${b.id}`,
      status: "Missing in GSTR-2B",
      matchMode: "Present in Zoho Books only",
      gstr2bGstin: "-",
      gstr2bVendor: "-",
      gstr2bInvNo: "-",
      gstr2bDate: "-",
      gstr2bTaxable: 0,
      gstr2bTax: 0,
      zohoBillNo: b.billNumber,
      zohoVendor: b.vendorName,
      zohoGstin: b.vendorGstin,
      zohoDate: b.date,
      zohoTaxable: b.taxableAmount,
      zohoTax: b.totalGst,
      taxDiff: b.totalGst,
      differences: ["Recorded in Zoho Books with GST, not found in uploaded GSTR-2B"],
      confirmed: false,
    });
  }

  return {
    period,
    summary: {
      totalRows: results.length,
      matchedPendingConfirmation: results.filter((r) => r.status.startsWith("Matched")).length,
      mismatched: results.filter((r) => r.status === "Mismatch").length,
      missingInZoho: results.filter((r) => r.status === "Missing in Zoho Books").length,
      missingInGstr2b: results.filter((r) => r.status === "Missing in GSTR-2B").length,
    },
    rows: results,
  };
}

// ---------------------------------------------------------------------------
// 4. SERVER-SIDE EXPORT GENERATORS (XLSX, CSV, B&W PDF, COMPLETE ZIP)
// ---------------------------------------------------------------------------

function formatCellValueForExport(fmt: string | undefined, val: any, forPdf = false): any {
  if (val === null || val === undefined || val === "") return "-";
  if (fmt === "currency") {
    const n = num(val);
    if (!forPdf) return round2(n);
    const sign = n < 0 ? "-" : "";
    return `${sign}Rs. ${Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (fmt === "number") return round2(num(val));
  if (fmt === "status") return String(val).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return String(val);
}

export function renderGstTableExcelBuffer(table: GstReportTable): Buffer {
  const aoa: any[][] = [
    ["CONCEPT TRUNK INTERIORS"],
    [table.title],
    [`${table.subtitle} | Generated: ${new Date().toLocaleString("en-IN")} | Records: ${table.rows.length}`],
    [table.sourceNote],
    [],
    ["#", ...table.columns.map((c) => c.header)],
  ];
  table.rows.forEach((row, idx) => {
    aoa.push([
      idx + 1,
      ...table.columns.map((c) => formatCellValueForExport(c.format, row[c.key], false)),
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 6; r < aoa.length; r++) {
    table.columns.forEach((c, cIdx) => {
      if (c.format === "currency") {
        const ref = XLSX.utils.encode_cell({ r, c: cIdx + 1 });
        if (ws[ref] && typeof ws[ref].v === "number") ws[ref].z = "₹#,##0.00";
      }
    });
  }
  ws["!cols"] = [{ wch: 6 }, ...table.columns.map((c) => ({ wch: Math.max(c.header.length + 4, 15) }))];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, table.title.replace(/[\\/?*[\]]/g, "").slice(0, 31));
  if (table.summary?.hsnSummary && Array.isArray(table.summary.hsnSummary)) {
    const hsnAoa: any[][] = [
      ["HSN / SAC", "Description", "Unit", "Quantity", "Taxable Value", "CGST", "SGST", "IGST", "Cess", "Total Value"],
      ...table.summary.hsnSummary.map((h: any) => [
        h.hsn_sac, h.description, h.unit, h.quantity, h.taxableAmount, h.cgst, h.sgst, h.igst, h.cess, h.totalValue,
      ]),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(hsnAoa), "HSN_SAC_Summary");
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export function renderGstTableCsvBuffer(table: GstReportTable): Buffer {
  const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [
    ["#", ...table.columns.map((c) => esc(c.header))].join(","),
    ...table.rows.map((row, idx) =>
      [
        idx + 1,
        ...table.columns.map((c) => esc(formatCellValueForExport(c.format, row[c.key], true))),
      ].join(",")
    ),
  ];
  return Buffer.from("\uFEFF" + lines.join("\n"), "utf8");
}

export function renderGstTablePdfBuffer(table: GstReportTable): Buffer {
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 10;
  const usableWidth = pageWidth - marginX * 2;
  const black: [number, number, number] = [17, 24, 39];
  const muted: [number, number, number] = [75, 85, 99];
  const headerBg: [number, number, number] = [243, 244, 246];
  const borderGray: [number, number, number] = [209, 213, 219];

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...muted);
  doc.text("CONCEPT TRUNK INTERIORS", marginX, 12);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(13);
  doc.setTextColor(...black);
  doc.text(table.title, marginX, 18.5);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(...muted);
  doc.text(`${table.subtitle} | Currency: INR (Rs.) | Records: ${table.rows.length}`, marginX, 23.5);
  doc.text(table.sourceNote.slice(0, 145), marginX, 27.5);

  doc.setDrawColor(...black);
  doc.setLineWidth(0.35);
  doc.line(marginX, 29.5, pageWidth - marginX, 29.5);

  const colCount = table.columns.length;
  const indexW = 8;
  const avail = usableWidth - indexW;
  const currCount = table.columns.filter((c) => c.format === "currency").length;
  const currW = colCount >= 11 ? 20 : 25;
  const dateW = 19;
  const statusW = 18;
  const dateCount = table.columns.filter((c) => c.format === "date").length;
  const statusCount = table.columns.filter((c) => c.format === "status").length;
  const textCount = Math.max(colCount - currCount - dateCount - statusCount, 1);
  const textW = Math.max((avail - currCount * currW - dateCount * dateW - statusCount * statusW) / textCount, 15);

  const columnStyles: Record<number, any> = { 0: { halign: "center", cellWidth: indexW } };
  table.columns.forEach((c, i) => {
    const isRight = c.format === "currency" || c.format === "number";
    const isCenter = c.format === "status";
    columnStyles[i + 1] = {
      halign: isRight ? "right" : isCenter ? "center" : "left",
      cellWidth: c.format === "currency" ? currW : c.format === "date" ? dateW : c.format === "status" ? statusW : textW,
    };
  });

  autoTable(doc, {
    startY: 32,
    margin: { left: marginX, right: marginX, top: 12, bottom: 12 },
    tableWidth: usableWidth,
    head: [["#", ...table.columns.map((c) => c.header)]],
    body: table.rows.map((row, idx) => [
      idx + 1,
      ...table.columns.map((c) => formatCellValueForExport(c.format, row[c.key], true)),
    ]),
    theme: "grid",
    columnStyles,
    didParseCell: (hook) => {
      const cs = columnStyles[hook.column.index];
      if (hook.section === "head" && cs?.halign) hook.cell.styles.halign = cs.halign;
    },
    styles: {
      font: "helvetica",
      fontSize: colCount > 10 ? 6.2 : 7,
      cellPadding: 1.8,
      textColor: black,
      lineColor: borderGray,
      lineWidth: 0.15,
      overflow: "linebreak",
    },
    headStyles: {
      fillColor: headerBg,
      textColor: black,
      fontStyle: "bold",
      fontSize: colCount > 10 ? 6.2 : 7,
      lineColor: black,
      lineWidth: 0.25,
    },
    alternateRowStyles: { fillColor: [250, 250, 250] },
    didDrawPage: (d) => {
      const pages = (doc.internal as any).getNumberOfPages();
      doc.setFontSize(7);
      doc.setTextColor(...muted);
      doc.text(`Page ${d.pageNumber} of ${pages}`, pageWidth - marginX, pageHeight - 6, { align: "right" });
    },
  });

  return Buffer.from(doc.output("arraybuffer"));
}

export async function buildMonthlyGstPackageZip(args: {
  financialYear?: string;
  month?: number | string;
  fromDate?: string;
  toDate?: string;
  userId: string;
  gstr2bReconcileRows?: any[];
}) {
  const suite = await buildMonthlyGstSuite(args, false);
  const { period, reports, dashboard } = suite;
  const fyShort = period.fyLabel.replace(/\s+/g, "_");
  const baseTag = `${period.monthName}_${period.calendarYear}_${fyShort}`;
  const entries: ZipEntry[] = [];

  const fileDefs: [string, GstReportTable][] = [
    ["1_GSTR1_Outward_Supplies", reports.gstr1],
    ["2_GSTR3B_Summary", reports.gstr3b],
    ["3_Purchase_Register", reports["purchase-register"]],
    ["4_Input_Tax_Credit_Report", reports["itc-report"]],
    ["5_GST_Tax_Summary", reports["gst-tax-summary"]],
  ];

  for (const [prefix, tbl] of fileDefs) {
    entries.push({ name: `${prefix}_${baseTag}.xlsx`, data: renderGstTableExcelBuffer(tbl) });
    entries.push({ name: `${prefix}_${baseTag}.pdf`, data: renderGstTablePdfBuffer(tbl) });
    entries.push({ name: `${prefix}_${baseTag}.csv`, data: renderGstTableCsvBuffer(tbl) });
  }

  // Optional 6th report: GSTR-2B Reconciliation if user uploaded & ran it
  let gstr2bIncluded = false;
  if (Array.isArray(args.gstr2bReconcileRows) && args.gstr2bReconcileRows.length > 0) {
    const recTable: GstReportTable = {
      reportKey: "gstr2b-reconcile",
      title: "GSTR-2B Reconciliation Report",
      subtitle: `Period: ${period.periodLabel}`,
      sourceNote: "Comparison between user-uploaded GSTR-2B and Zoho Books Purchase Register.",
      columns: [
        { header: "Status", key: "status", format: "text" },
        { header: "User Confirmed", key: "confirmed", format: "text" },
        { header: "2B GSTIN", key: "gstr2bGstin", format: "text" },
        { header: "2B Inv #", key: "gstr2bInvNo", format: "text" },
        { header: "2B Tax", key: "gstr2bTax", format: "currency" },
        { header: "Zoho Bill #", key: "zohoBillNo", format: "text" },
        { header: "Zoho Vendor", key: "zohoVendor", format: "text" },
        { header: "Zoho Tax", key: "zohoTax", format: "currency" },
        { header: "Tax Diff", key: "taxDiff", format: "currency" },
      ],
      rows: args.gstr2bReconcileRows.map((r) => ({ ...r, confirmed: r.confirmed ? "Yes" : "Pending" })),
    };
    entries.push({ name: `6_GSTR2B_Reconciliation_${baseTag}.xlsx`, data: renderGstTableExcelBuffer(recTable) });
    entries.push({ name: `6_GSTR2B_Reconciliation_${baseTag}.pdf`, data: renderGstTablePdfBuffer(recTable) });
    gstr2bIncluded = true;
  }

  const manifest = [
    `MONTHLY GST REPORTS PACKAGE`,
    `Period: ${period.periodLabel} (${period.fyLabel})`,
    `Generated: ${new Date().toLocaleString("en-IN")}`,
    `Total Vendor Bills: ${dashboard.totalVendorBills}`,
    `Purchase Taxable Value: Rs. ${dashboard.totalPurchaseTaxableValue.toFixed(2)}`,
    `Total Input GST (Bills): Rs. ${dashboard.totalInputGst.toFixed(2)}`,
    `Total Output GST (Net): Rs. ${dashboard.totalOutputGst.toFixed(2)}`,
    "",
    "Included Reports:",
    "1. GSTR-1 Outward Supplies (Working Sheet from Zoho Invoices & Credit Notes) [.xlsx, .pdf, .csv]",
    "2. GSTR-3B Summary (Working Sheet from Zoho GL & Transactions) [.xlsx, .pdf, .csv]",
    "3. Purchase Register / Vendor Bills [.xlsx, .pdf, .csv]",
    "4. Input Tax Credit (ITC) Report [.xlsx, .pdf, .csv]",
    "5. GST Tax Summary [.xlsx, .pdf, .csv]",
    gstr2bIncluded
      ? "6. GSTR-2B Reconciliation Report [.xlsx, .pdf]"
      : "6. GSTR-2B Reconciliation Report: NOT INCLUDED (Zoho Books public API does not expose live GSTN GSTR-2B; upload your GSTR-2B JSON/CSV/Excel in the Reconciliation tab to include it).",
    "",
    "Warnings / Notes:",
    ...dashboard.warnings.map((w) => `- ${w}`),
  ].join("\n");

  entries.push({ name: `0_Package_Summary_and_Status.txt`, data: Buffer.from(manifest, "utf8") });

  const zipBuf = buildZipBuffer(entries);
  const zipFilename = `GST_Reports_${baseTag}.zip`;
  const stored = storeTempZip(zipFilename, zipBuf, args.userId);
  return {
    zipFilename,
    downloadToken: stored.token,
    sizeBytes: stored.sizeBytes,
    expiresAt: stored.expiresAt,
    gstr2bIncluded,
    warnings: dashboard.warnings,
  };
}
