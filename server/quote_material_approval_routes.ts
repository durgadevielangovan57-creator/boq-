import type { Express, NextFunction, Request, Response } from "express";
import { randomUUID } from "crypto";
import { pool, query } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { ensureMaterialPriceHistory } from "./material_price_history";

/**
 * =====================================================================
 * QUOTE -> MATERIALS APPROVAL & HISTORY  (additive / isolated)
 * ---------------------------------------------------------------------
 * Allows users to select individual or multiple vendor-quoted materials
 * (from one or multiple quotes/vendors) and submit them for Admin
 * approval without touching `materials` until approved.
 *
 * Reuses existing `material_submissions` + `material_price_history` tables
 * with three quote sources:
 *   - 'quote_rate_update'   : existing (material + shop) row rate update
 *   - 'quote_shop_material' : existing catalog material mapped to a shop
 *   - 'quote_new_material'  : brand-new material creation approval
 *
 * On approval:
 *   - quote_rate_update   -> updates existing materials.rate in place
 *   - quote_shop_material -> reuses existing (shop, material) if created
 *                            meanwhile, else inserts one shop-specific row
 *   - quote_new_material  -> reuses existing (shop, material) if created
 *                            meanwhile, else inserts new materials row
 *   - Trigger writes material_price_history; we enrich changed_by + note
 *     (including submitter, approver, vendor, shop, and quote ref).
 *
 * On rejection:
 *   - Marks submission approved = false with approver, timestamp, reason.
 *   - Never touches or creates rows in `materials`.
 * =====================================================================
 */

export const QUOTE_RATE_UPDATE_SOURCE = "quote_rate_update";
export const QUOTE_SHOP_MATERIAL_SOURCE = "quote_shop_material";
export const QUOTE_NEW_MATERIAL_SOURCE = "quote_new_material";
export const QUOTE_SOURCES = [
  QUOTE_RATE_UPDATE_SOURCE,
  QUOTE_SHOP_MATERIAL_SOURCE,
  QUOTE_NEW_MATERIAL_SOURCE,
] as const;

const SUBMIT_ROLES = ["admin", "software_team", "purchase_team", "finance_team", "pre_sales", "super_admin"];
const APPROVER_ROLES = ["admin", "software_team", "purchase_team", "finance_team", "super_admin"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EPS = 0.005;
const MAX_RATE = 1_000_000_000;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const str = (v: unknown): string | null => {
  const t = String(v ?? "").trim();
  return t === "" ? null : t;
};
const whoUser = (u: any): string => u?.fullName || u?.username || u?.name || "Unknown";

let ensured: Promise<void> | null = null;
export function ensureQuoteMaterialApprovalColumns(): Promise<void> {
  if (ensured) return ensured;
  ensured = (async () => {
    const stmts = [
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS requested_by_name TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_id TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_item_id TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_number TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_title TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_vendor_id TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_vendor_name TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS quote_remarks TEXT`,
      `ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS approved_material_id TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_ms_quote_pending
         ON material_submissions (source, COALESCE(previous_material_id, ''), LOWER(TRIM(COALESCE(material_name, ''))), COALESCE(shop_id::text, ''))
         WHERE approved IS NULL AND source IN ('quote_rate_update', 'quote_shop_material', 'quote_new_material')`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_ms_quote_item_locked
         ON material_submissions (quote_id, quote_item_id)
         WHERE approved IS NOT FALSE
           AND quote_id IS NOT NULL
           AND quote_item_id IS NOT NULL
           AND source IN ('quote_rate_update', 'quote_shop_material', 'quote_new_material')`,
      `CREATE INDEX IF NOT EXISTS idx_ms_quote_source_submitted
         ON material_submissions (source, submitted_at DESC)
         WHERE source IN ('quote_rate_update', 'quote_shop_material', 'quote_new_material')`,
    ];
    try {
      for (const s of stmts) await query(s);
    } catch (err: any) {
      ensured = null;
      console.error("[quote-material-approvals] schema setup failed:", err?.message || err);
      throw err;
    }
  })();
  return ensured;
}

const NOT_ARCHIVED_SQL = `
  COALESCE(m.disabled, false) = false
  AND m.approved IS NOT FALSE
  AND NOT EXISTS (
    SELECT 1 FROM archive_records ar
    WHERE ar.module = 'materials'
      AND ar.origin_id = m.id::text
      AND ar.status IN ('archived', 'trashed')
  )`;

interface MaterialResolution {
  matchType: "existing_shop_material" | "existing_material_new_shop" | "new_material";
  source: (typeof QUOTE_SOURCES)[number];
  existingMaterial: any | null;
  baseMaterial: any | null;
  template: any | null;
}

/**
 * Resolves a quoted item + target shop against the Materials Master and
 * templates without mutating any data. Ensures existing IDs are reused and no
 * duplicate shop-material associations are created.
 */
async function resolveMaterialMatch(
  runner: { query: Function },
  params: {
    materialId?: string | null;
    name: string;
    shopId?: string | null;
    brandname?: string | null;
  },
): Promise<MaterialResolution> {
  const { materialId, name, shopId, brandname } = params;
  const cleanName = norm(name);
  const cleanBrand = norm(brandname);

  let baseMaterial: any | null = null;
  if (materialId && UUID_RE.test(materialId)) {
    const r = await runner.query(
      `SELECT m.*, s.name AS shop_name
         FROM materials m
         LEFT JOIN shops s ON s.id = m.shop_id
        WHERE m.id::text = $1 AND ${NOT_ARCHIVED_SQL}
        LIMIT 1`,
      [materialId],
    );
    baseMaterial = r.rows[0] || null;
  }

  // 1. Check if the exact material already exists for the target shop
  if (shopId && UUID_RE.test(shopId)) {
    if (baseMaterial && String(baseMaterial.shop_id) === String(shopId)) {
      return {
        matchType: "existing_shop_material",
        source: QUOTE_RATE_UPDATE_SOURCE,
        existingMaterial: baseMaterial,
        baseMaterial,
        template: null,
      };
    }

    const templateId = baseMaterial?.template_id ? String(baseMaterial.template_id) : null;
    const lookupName = baseMaterial?.name ? norm(baseMaterial.name) : cleanName;
    const lookupBrand = baseMaterial?.brandname ? norm(baseMaterial.brandname) : cleanBrand;

    if (lookupName || templateId) {
      const inShop = await runner.query(
        `SELECT m.*, s.name AS shop_name
           FROM materials m
           LEFT JOIN shops s ON s.id = m.shop_id
          WHERE m.shop_id::text = $1
            AND ${NOT_ARCHIVED_SQL}
            AND (
              ($2::text IS NOT NULL AND m.template_id::text = $2::text)
              OR LOWER(TRIM(m.name)) = $3
            )
          ORDER BY
            CASE WHEN $4 <> '' AND LOWER(TRIM(COALESCE(m.brandname, ''))) = $4 THEN 0 ELSE 1 END,
            CASE WHEN $2::text IS NOT NULL AND m.template_id::text = $2::text THEN 0 ELSE 1 END,
            m.created_at ASC
          LIMIT 1`,
        [shopId, templateId, lookupName, lookupBrand],
      );
      if (inShop.rows[0]) {
        return {
          matchType: "existing_shop_material",
          source: QUOTE_RATE_UPDATE_SOURCE,
          existingMaterial: inShop.rows[0],
          baseMaterial: baseMaterial || inShop.rows[0],
          template: null,
        };
      }
    }
  }

  // 2. Material exists in another shop or in material_templates -> new shop association
  if (baseMaterial) {
    return {
      matchType: "existing_material_new_shop",
      source: QUOTE_SHOP_MATERIAL_SOURCE,
      existingMaterial: null,
      baseMaterial,
      template: null,
    };
  }

  if (cleanName) {
    const anyShopMat = await runner.query(
      `SELECT m.*, s.name AS shop_name
         FROM materials m
         LEFT JOIN shops s ON s.id = m.shop_id
        WHERE LOWER(TRIM(m.name)) = $1 AND ${NOT_ARCHIVED_SQL}
        ORDER BY
          CASE WHEN $2 <> '' AND LOWER(TRIM(COALESCE(m.brandname, ''))) = $2 THEN 0 ELSE 1 END,
          m.created_at DESC
        LIMIT 1`,
      [cleanName, cleanBrand],
    );
    if (anyShopMat.rows[0]) {
      return {
        matchType: "existing_material_new_shop",
        source: QUOTE_SHOP_MATERIAL_SOURCE,
        existingMaterial: null,
        baseMaterial: anyShopMat.rows[0],
        template: null,
      };
    }

    const tmplRes = await runner.query(
      `SELECT * FROM material_templates
        WHERE LOWER(TRIM(name)) = $1
          AND COALESCE(is_archived, false) = false
          AND COALESCE(is_trashed, false) = false
        ORDER BY created_at DESC
        LIMIT 1`,
      [cleanName],
    );
    if (tmplRes.rows[0]) {
      return {
        matchType: "existing_material_new_shop",
        source: QUOTE_SHOP_MATERIAL_SOURCE,
        existingMaterial: null,
        baseMaterial: null,
        template: tmplRes.rows[0],
      };
    }
  }

  // 3. Brand-new material not yet in Materials Master or templates
  return {
    matchType: "new_material",
    source: QUOTE_NEW_MATERIAL_SOURCE,
    existingMaterial: null,
    baseMaterial: null,
    template: null,
  };
}

/**
 * Checks whether an equivalent request is already waiting in `material_submissions`
 * so we never create duplicate pending requests.
 */
async function findPendingDuplicate(
  runner: { query: Function },
  params: { shopId: string; existingMaterialId?: string | null; materialName: string },
) {
  const { shopId, existingMaterialId, materialName } = params;
  const cleanName = norm(materialName);
  const res = await runner.query(
    `SELECT id::text AS id, source, rate, requested_by_name, submitted_at
       FROM material_submissions
      WHERE approved IS NULL
        AND shop_id::text = $1
        AND (
          ($2::text IS NOT NULL AND previous_material_id = $2::text)
          OR ($3 <> '' AND LOWER(TRIM(COALESCE(material_name, ''))) = $3)
        )
      ORDER BY submitted_at DESC
      LIMIT 1`,
    [shopId, existingMaterialId || null, cleanName],
  );
  return res.rows[0] || null;
}

/**
 * Enforces "1 material = max 1 selected rate from a quote":
 * Once a quoted material/item in a quote has a Pending or Approved submission,
 * another rate cannot be selected from that quote (unless rejected).
 */
async function findQuoteItemSelectionLock(
  runner: { query: Function },
  params: { quoteId: string; quoteItemId?: string | null; materialName: string },
) {
  const { quoteId, quoteItemId, materialName } = params;
  const cleanName = norm(materialName);
  const res = await runner.query(
    `SELECT ms.id::text AS id,
            ms.approved,
            ms.rate,
            ms.quote_vendor_name,
            COALESCE(s.name, ms.requested_shop_name) AS shop_name,
            ms.requested_by_name,
            ms.approved_by_name,
            ms.submitted_at,
            ms.approved_at
       FROM material_submissions ms
       LEFT JOIN shops s ON s.id = ms.shop_id
      WHERE ms.source = ANY($1::text[])
        AND ms.approved IS NOT FALSE
        AND ms.quote_id = $2
        AND (
          ($3::text IS NOT NULL AND ms.quote_item_id = $3::text)
          OR ($4 <> '' AND LOWER(TRIM(COALESCE(ms.material_name, ''))) = $4)
        )
      ORDER BY (ms.approved IS TRUE) DESC, ms.submitted_at DESC
      LIMIT 1`,
    [QUOTE_SOURCES, quoteId, quoteItemId || null, cleanName],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    status: row.approved === true ? "approved" : "pending",
    rate: row.rate != null ? Number(row.rate) : null,
    vendorName: row.quote_vendor_name || row.shop_name || "Vendor",
    shopName: row.shop_name || null,
    requestedBy: row.requested_by_name || null,
    approvedBy: row.approved_by_name || null,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
  };
}

export async function registerQuoteMaterialApprovalRoutes(app: Express) {
  try {
    await ensureQuoteMaterialApprovalColumns();
    await ensureMaterialPriceHistory();
  } catch {
    /* retried lazily by each handler */
  }

  // ------------------------------------------------------------------
  // 1. Preview quoted items across one or multiple selected quotes
  // ------------------------------------------------------------------
  app.get(
    "/api/quote-material-approvals/preview",
    authMiddleware,
    requireRole(...SUBMIT_ROLES),
    async (req: Request, res: Response) => {
      try {
        await ensureQuoteMaterialApprovalColumns();

        const rawIds = String(req.query.quoteIds || req.query.quoteId || "").trim();
        const quoteIds = Array.from(
          new Set(
            rawIds
              .split(",")
              .map((s) => s.trim())
              .filter((id) => UUID_RE.test(id)),
          ),
        );
        if (quoteIds.length === 0) {
          return res.status(400).json({ message: "Select at least one quote." });
        }

        const quotesRes = await query(
          `SELECT * FROM et_fb_quotes WHERE id = ANY($1::uuid[]) ORDER BY created_at DESC`,
          [quoteIds],
        );
        if (quotesRes.rows.length === 0) {
          return res.status(404).json({ message: "No matching quotes found." });
        }

        const shopsRes = await query(
          `SELECT id::text AS id, name, owner_id::text AS owner_id, city
             FROM shops
            WHERE COALESCE(disabled, false) = false AND approved IS NOT FALSE
            ORDER BY name ASC`,
        );
        const shops = shopsRes.rows;
        const shopByOwner = new Map<string, any>();
        const shopByName = new Map<string, any>();
        for (const s of shops) {
          if (s.owner_id) shopByOwner.set(String(s.owner_id), s);
          if (s.name) shopByName.set(norm(s.name), s);
        }

        const matchShop = (vendorId?: string | null, ...names: Array<string | null | undefined>) => {
          if (vendorId && !String(vendorId).startsWith("open-") && shopByOwner.has(String(vendorId))) {
            return shopByOwner.get(String(vendorId));
          }
          for (const n of names) {
            const k = norm(n);
            if (k && shopByName.has(k)) return shopByName.get(k);
          }
          return null;
        };

        const catsRes = await query(
          `SELECT DISTINCT name FROM material_categories WHERE NULLIF(TRIM(name), '') IS NOT NULL ORDER BY name ASC`,
        ).catch(() => ({ rows: [] as any[] }));

        const candidates: any[] = [];

        for (const quote of quotesRes.rows) {
          const itemsRes = await query(
            `SELECT * FROM et_fb_quote_items WHERE quote_id = $1 ORDER BY sort_order ASC`,
            [quote.id],
          );

          if (quote.quote_kind === "bom_vendor") {
            const matchedShop = matchShop(null, quote.bom_shop_name);
            for (const it of itemsRes.rows) {
              const rawRate = it.vendor_rate != null ? Number(it.vendor_rate) : null;
              if (rawRate == null || !Number.isFinite(rawRate) || rawRate <= 0) continue;

              const resolution = await resolveMaterialMatch(
                { query },
                {
                  materialId: it.material_id,
                  name: it.item_name,
                  shopId: matchedShop?.id || null,
                },
              );

              const refMeta = resolution.existingMaterial || resolution.baseMaterial || resolution.template;
              const prevRate =
                resolution.matchType === "existing_shop_material" && resolution.existingMaterial?.rate != null
                  ? Number(resolution.existingMaterial.rate)
                  : null;
              const isSameRate = prevRate !== null && Math.abs(prevRate - rawRate) < EPS;
              const pending =
                matchedShop?.id
                  ? await findPendingDuplicate(
                      { query },
                      {
                        shopId: matchedShop.id,
                        existingMaterialId: resolution.existingMaterial?.id || null,
                        materialName: refMeta?.name || it.item_name,
                      },
                    )
                  : null;
              const quoteSelectionLock = await findQuoteItemSelectionLock(
                { query },
                {
                  quoteId: quote.id,
                  quoteItemId: it.id,
                  materialName: refMeta?.name || it.item_name,
                },
              );

              candidates.push({
                rowKey: `${quote.id}::${it.id}::bom`,
                quoteId: quote.id,
                quoteNumber: quote.quote_number,
                quoteTitle: quote.title,
                quoteKind: quote.quote_kind,
                quoteStatus: quote.status,
                quoteItemId: it.id,
                vendorId: null,
                vendorName: quote.bom_shop_name || "Vendor",
                matchedShopId: matchedShop?.id || null,
                matchedShopName: matchedShop?.name || null,
                itemName: it.item_name,
                unit: str(it.unit) || str(it.uom) || refMeta?.unit || "pcs",
                quantity: it.quantity != null ? Number(it.quantity) : null,
                quotedRate: rawRate,
                originalQuoteRate: it.original_rate != null ? Number(it.original_rate) : null,
                vendorRateEntered: it.vendor_rate_entered === true,
                remarks: null,
                matchType: resolution.matchType,
                source: resolution.source,
                existingMaterialId: resolution.existingMaterial?.id || null,
                baseMaterialId: resolution.baseMaterial?.id || null,
                templateId: refMeta?.template_id || resolution.template?.id || null,
                previousRate: prevRate,
                isSameRate,
                pendingDuplicate: pending
                  ? {
                      id: pending.id,
                      rate: Number(pending.rate),
                      requestedBy: pending.requested_by_name || null,
                      submittedAt: pending.submitted_at,
                    }
                  : null,
                quoteSelectionLock,
                metadata: {
                  category: refMeta?.category || "",
                  subcategory: refMeta?.subcategory || "",
                  brandname: refMeta?.brandname || "",
                  modelnumber: refMeta?.modelnumber || "",
                  product: refMeta?.product || "",
                  technicalspecification: refMeta?.technicalspecification || str(it.spec) || str(it.description) || "",
                  hsn_code: refMeta?.hsn_code || "",
                  sac_code: refMeta?.sac_code || "",
                },
              });
            }
          } else {
            const respRes = await query(
              `SELECT resp.*, rec.shop_name AS rec_shop_name, rec.status AS rec_status,
                      u.full_name AS user_full_name, u.username AS user_username, u.company_name AS user_company_name
                 FROM et_fb_quote_responses resp
                 LEFT JOIN et_fb_quote_recipients rec
                        ON rec.quote_id = resp.quote_id AND rec.vendor_id = resp.vendor_id
                 LEFT JOIN users u
                        ON u.id::text = resp.vendor_id
                WHERE resp.quote_id = $1
                  AND resp.rate IS NOT NULL
                ORDER BY resp.updated_at DESC`,
              [quote.id],
            );

            const itemById = new Map<string, any>(itemsRes.rows.map((it: any) => [String(it.id), it]));

            for (const resp of respRes.rows) {
              const it = itemById.get(String(resp.item_id));
              if (!it) continue;
              const rawRate = Number(resp.rate);
              if (!Number.isFinite(rawRate) || rawRate <= 0) continue;

              const vendorDisplayName =
                str(resp.rec_shop_name) ||
                str(resp.user_company_name) ||
                str(resp.user_full_name) ||
                str(resp.user_username) ||
                String(resp.vendor_id);

              const matchedShop = matchShop(
                resp.vendor_id,
                resp.rec_shop_name,
                resp.user_company_name,
                resp.user_full_name,
              );

              const resolution = await resolveMaterialMatch(
                { query },
                {
                  materialId: it.material_id,
                  name: it.item_name,
                  shopId: matchedShop?.id || null,
                },
              );

              const refMeta = resolution.existingMaterial || resolution.baseMaterial || resolution.template;
              const prevRate =
                resolution.matchType === "existing_shop_material" && resolution.existingMaterial?.rate != null
                  ? Number(resolution.existingMaterial.rate)
                  : null;
              const isSameRate = prevRate !== null && Math.abs(prevRate - rawRate) < EPS;
              const pending =
                matchedShop?.id
                  ? await findPendingDuplicate(
                      { query },
                      {
                        shopId: matchedShop.id,
                        existingMaterialId: resolution.existingMaterial?.id || null,
                        materialName: refMeta?.name || it.item_name,
                      },
                    )
                  : null;
              const quoteSelectionLock = await findQuoteItemSelectionLock(
                { query },
                {
                  quoteId: quote.id,
                  quoteItemId: it.id,
                  materialName: refMeta?.name || it.item_name,
                },
              );

              candidates.push({
                rowKey: `${quote.id}::${it.id}::${resp.vendor_id}`,
                quoteId: quote.id,
                quoteNumber: quote.quote_number,
                quoteTitle: quote.title,
                quoteKind: quote.quote_kind,
                quoteStatus: resp.rec_status || quote.status,
                quoteItemId: it.id,
                vendorId: resp.vendor_id,
                vendorName: vendorDisplayName,
                matchedShopId: matchedShop?.id || null,
                matchedShopName: matchedShop?.name || null,
                itemName: it.item_name,
                unit: str(it.unit) || str(it.uom) || refMeta?.unit || "pcs",
                quantity: it.quantity != null ? Number(it.quantity) : null,
                quotedRate: rawRate,
                originalQuoteRate: null,
                vendorRateEntered: true,
                remarks: str(resp.remarks),
                matchType: resolution.matchType,
                source: resolution.source,
                existingMaterialId: resolution.existingMaterial?.id || null,
                baseMaterialId: resolution.baseMaterial?.id || null,
                templateId: refMeta?.template_id || resolution.template?.id || null,
                previousRate: prevRate,
                isSameRate,
                pendingDuplicate: pending
                  ? {
                      id: pending.id,
                      rate: Number(pending.rate),
                      requestedBy: pending.requested_by_name || null,
                      submittedAt: pending.submitted_at,
                    }
                  : null,
                quoteSelectionLock,
                metadata: {
                  category: refMeta?.category || "",
                  subcategory: refMeta?.subcategory || "",
                  brandname: refMeta?.brandname || "",
                  modelnumber: refMeta?.modelnumber || "",
                  product: refMeta?.product || "",
                  technicalspecification: refMeta?.technicalspecification || str(it.spec) || str(it.description) || "",
                  hsn_code: refMeta?.hsn_code || "",
                  sac_code: refMeta?.sac_code || "",
                },
              });
            }
          }
        }

        res.json({
          quotes: quotesRes.rows.map((q: any) => ({
            id: q.id,
            quote_number: q.quote_number,
            title: q.title,
            quote_kind: q.quote_kind,
            status: q.status,
            bom_shop_name: q.bom_shop_name,
          })),
          candidates,
          shops: shops.map((s: any) => ({ id: s.id, name: s.name, city: s.city || null })),
          categories: catsRes.rows.map((c: any) => c.name),
        });
      } catch (err: any) {
        console.error("[quote-material-approvals] preview error:", err?.message || err);
        res.status(500).json({ message: "Failed to load quoted materials preview" });
      }
    },
  );

  // ------------------------------------------------------------------
  // 2. Live match check when user changes target shop in Preview Modal
  // ------------------------------------------------------------------
  app.post(
    "/api/quote-material-approvals/check-match",
    authMiddleware,
    requireRole(...SUBMIT_ROLES),
    async (req: Request, res: Response) => {
      try {
        await ensureQuoteMaterialApprovalColumns();
        const shopId = String(req.body?.shopId || "").trim();
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (!UUID_RE.test(shopId)) return res.status(400).json({ message: "Valid shopId is required" });

        const results: Record<string, any> = {};
        for (const it of items.slice(0, 500)) {
          const resolution = await resolveMaterialMatch(
            { query },
            {
              materialId: it.materialId || null,
              name: String(it.itemName || ""),
              shopId,
              brandname: it.brandname || null,
            },
          );
          const refMeta = resolution.existingMaterial || resolution.baseMaterial || resolution.template;
          const prevRate =
            resolution.matchType === "existing_shop_material" && resolution.existingMaterial?.rate != null
              ? Number(resolution.existingMaterial.rate)
              : null;
          const quotedRate = Number(it.quotedRate);
          const isSameRate = prevRate !== null && Number.isFinite(quotedRate) && Math.abs(prevRate - quotedRate) < EPS;
          const pending = await findPendingDuplicate(
            { query },
            {
              shopId,
              existingMaterialId: resolution.existingMaterial?.id || null,
              materialName: refMeta?.name || String(it.itemName || ""),
            },
          );
          results[String(it.rowKey)] = {
            matchType: resolution.matchType,
            source: resolution.source,
            existingMaterialId: resolution.existingMaterial?.id || null,
            baseMaterialId: resolution.baseMaterial?.id || null,
            templateId: refMeta?.template_id || resolution.template?.id || null,
            previousRate: prevRate,
            isSameRate,
            pendingDuplicate: pending
              ? {
                  id: pending.id,
                  rate: Number(pending.rate),
                  requestedBy: pending.requested_by_name || null,
                  submittedAt: pending.submitted_at,
                }
              : null,
          };
        }
        res.json({ results });
      } catch (err: any) {
        console.error("[quote-material-approvals] check-match error:", err?.message || err);
        res.status(500).json({ message: "Failed to check material match" });
      }
    },
  );

  // ------------------------------------------------------------------
  // 3. Submit selected quoted materials for Admin approval
  // ------------------------------------------------------------------
  app.post(
    "/api/quote-material-approvals/submit",
    authMiddleware,
    requireRole(...SUBMIT_ROLES),
    async (req: Request, res: Response) => {
      try {
        await ensureQuoteMaterialApprovalColumns();
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        if (items.length === 0) {
          return res.status(400).json({ message: "Select at least one material to submit." });
        }
        if (items.length > 500) {
          return res.status(400).json({ message: "Too many items in one submission (max 500)." });
        }

        const user = (req as any).user;
        const submitterName = whoUser(user);
        const created: any[] = [];
        const skipped: { itemName: string; vendorName: string; reason: string }[] = [];
        const seenInBatch = new Set<string>();
        const seenMaterialInBatch = new Set<string>();

        for (const raw of items) {
          const quoteId = str(raw.quoteId);
          const quoteItemId = str(raw.quoteItemId);
          const shopId = str(raw.shopId);
          const rate = Number(raw.requestedRate ?? raw.quotedRate);
          const inputName = str(raw.itemName) || "";
          const vendorNameInput = str(raw.vendorName) || "";

          if (!quoteId || !UUID_RE.test(quoteId)) {
            skipped.push({ itemName: inputName || "(unknown)", vendorName: vendorNameInput, reason: "Invalid quote reference" });
            continue;
          }
          if (!shopId || !UUID_RE.test(shopId)) {
            skipped.push({ itemName: inputName || "(unknown)", vendorName: vendorNameInput, reason: "No matching BOQ shop selected" });
            continue;
          }
          if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_RATE) {
            skipped.push({ itemName: inputName || "(unknown)", vendorName: vendorNameInput, reason: "Quoted rate must be greater than 0" });
            continue;
          }

          const qRes = await query(`SELECT id, quote_number, title, bom_shop_name FROM et_fb_quotes WHERE id = $1`, [quoteId]);
          const quote = qRes.rows[0];
          if (!quote) {
            skipped.push({ itemName: inputName || "(unknown)", vendorName: vendorNameInput, reason: "Quote not found" });
            continue;
          }

          const sRes = await query(
            `SELECT id::text AS id, name FROM shops WHERE id::text = $1 AND COALESCE(disabled, false) = false AND approved IS NOT FALSE`,
            [shopId],
          );
          const shop = sRes.rows[0];
          if (!shop) {
            skipped.push({ itemName: inputName || "(unknown)", vendorName: vendorNameInput, reason: "Selected shop is inactive or not found" });
            continue;
          }

          let quoteItem: any = null;
          if (quoteItemId && UUID_RE.test(quoteItemId)) {
            const qiRes = await query(`SELECT * FROM et_fb_quote_items WHERE id = $1 AND quote_id = $2`, [quoteItemId, quoteId]);
            quoteItem = qiRes.rows[0] || null;
          }

          const finalName = inputName || str(quoteItem?.item_name);
          if (!finalName) {
            skipped.push({ itemName: "(unnamed)", vendorName: vendorNameInput, reason: "Material name is required" });
            continue;
          }

          const resolution = await resolveMaterialMatch(
            { query },
            {
              materialId: quoteItem?.material_id || str(raw.existingMaterialId) || str(raw.baseMaterialId),
              name: finalName,
              shopId: shop.id,
              brandname: str(raw.brandname),
            },
          );

          const refMeta = resolution.existingMaterial || resolution.baseMaterial || resolution.template;
          const canonicalName = resolution.existingMaterial?.name || refMeta?.name || finalName;
          const previousMaterialId =
            resolution.matchType === "existing_shop_material"
              ? String(resolution.existingMaterial.id)
              : resolution.baseMaterial?.id
                ? String(resolution.baseMaterial.id)
                : null;
          const templateId = refMeta?.template_id || resolution.template?.id || null;
          const previousRate =
            resolution.matchType === "existing_shop_material" && resolution.existingMaterial?.rate != null
              ? Number(resolution.existingMaterial.rate)
              : null;

          if (previousRate !== null && Math.abs(previousRate - rate) < EPS) {
            skipped.push({
              itemName: canonicalName,
              vendorName: vendorNameInput || shop.name,
              reason: `Quoted rate matches current rate (₹${previousRate.toFixed(2)})`,
            });
            continue;
          }

          const materialLockKey =
            resolution.existingMaterial?.id ||
            resolution.baseMaterial?.id ||
            templateId ||
            norm(canonicalName);
          if (seenMaterialInBatch.has(materialLockKey)) {
            skipped.push({
              itemName: canonicalName,
              vendorName: vendorNameInput || shop.name,
              reason: "Only one rate can be selected per material in a submission",
            });
            continue;
          }

          const quoteLock = await findQuoteItemSelectionLock(
            { query },
            {
              quoteId: quote.id,
              quoteItemId,
              materialName: canonicalName,
            },
          );
          if (quoteLock) {
            skipped.push({
              itemName: canonicalName,
              vendorName: vendorNameInput || shop.name,
              reason: `Already ${quoteLock.status === "approved" ? "approved" : "pending approval"} from this quote (${quoteLock.vendorName} at ₹${quoteLock.rate ?? "-"})`,
            });
            continue;
          }

          const batchKey = `${shop.id}::${resolution.existingMaterial?.id || norm(canonicalName)}`;
          if (seenInBatch.has(batchKey)) {
            skipped.push({
              itemName: canonicalName,
              vendorName: vendorNameInput || shop.name,
              reason: "Duplicate selection for the same material & shop in this batch",
            });
            continue;
          }
          seenMaterialInBatch.add(materialLockKey);
          seenInBatch.add(batchKey);

          const pendingDup = await findPendingDuplicate(
            { query },
            {
              shopId: shop.id,
              existingMaterialId: resolution.existingMaterial?.id || null,
              materialName: canonicalName,
            },
          );
          if (pendingDup) {
            skipped.push({
              itemName: canonicalName,
              vendorName: vendorNameInput || shop.name,
              reason: "Already pending approval for this material & shop",
            });
            continue;
          }

          const finalVendorName = vendorNameInput || str(quote.bom_shop_name) || shop.name;
          const unit = str(raw.unit) || str(quoteItem?.unit) || str(quoteItem?.uom) || str(refMeta?.unit) || "pcs";
          const category = str(raw.category) || str(refMeta?.category);
          const subcategory = str(raw.subcategory) || str(refMeta?.subcategory);
          const brandname = str(raw.brandname) || str(refMeta?.brandname);
          const modelnumber = str(raw.modelnumber) || str(refMeta?.modelnumber);
          const product = str(raw.product) || str(refMeta?.product);
          const techSpec =
            str(raw.technicalspecification) ||
            str(refMeta?.technicalspecification) ||
            str(quoteItem?.spec) ||
            str(quoteItem?.description);
          const hsnCode = str(raw.hsn_code) || str(refMeta?.hsn_code);
          const sacCode = str(raw.sac_code) || str(refMeta?.sac_code);
          const image = str(refMeta?.image);

          const id = randomUUID();
          const roundedRate = Math.round(rate * 100) / 100;
          const ins = await query(
            `INSERT INTO material_submissions
               (id, template_id, shop_id, rate, unit, category, subcategory, product, brandname, modelnumber,
                technicalspecification, image, hsn_code, sac_code, submitted_by, submitted_at, approved,
                source, previous_material_id, material_name, requested_shop_name, previous_shop_name, previous_rate,
                requested_by_name, quote_id, quote_item_id, quote_number, quote_title, quote_vendor_id,
                quote_vendor_name, quote_remarks)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW(),NULL,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
             ON CONFLICT DO NOTHING
             RETURNING *`,
            [
              id,
              templateId,
              shop.id,
              roundedRate,
              unit,
              category,
              subcategory,
              product,
              brandname,
              modelnumber,
              techSpec,
              image,
              hsnCode,
              sacCode,
              user?.id ?? null,
              resolution.source,
              previousMaterialId,
              canonicalName,
              shop.name,
              resolution.matchType === "existing_shop_material"
                ? shop.name
                : resolution.baseMaterial?.shop_name || null,
              previousRate,
              submitterName,
              quote.id,
              quoteItemId,
              quote.quote_number,
              quote.title,
              str(raw.vendorId),
              finalVendorName,
              str(raw.remarks),
            ],
          );

          if (ins.rows.length > 0) {
            created.push(ins.rows[0]);
          } else {
            skipped.push({
              itemName: canonicalName,
              vendorName: finalVendorName,
              reason: "Already pending approval for this material & shop",
            });
          }
        }

        res.status(created.length > 0 ? 201 : 200).json({
          created: created.length,
          skipped,
          submissions: created,
          message:
            created.length > 0
              ? `${created.length} quote rate request(s) submitted for Admin approval${skipped.length ? `, ${skipped.length} skipped` : ""}.`
              : "No new requests were created.",
        });
      } catch (err: any) {
        console.error("[quote-material-approvals] submit error:", err?.message || err);
        res.status(500).json({ message: "Failed to submit quoted materials for approval" });
      }
    },
  );

  // ------------------------------------------------------------------
  // 4. Interceptor: Approve (ONLY for quote_rate_update / quote_shop_material / quote_new_material)
  // ------------------------------------------------------------------
  app.post(
    "/api/material-submissions/:id/approve",
    authMiddleware,
    async (req: Request, res: Response, next: NextFunction) => {
      let probe: any;
      try {
        const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
        probe = r.rows[0];
      } catch {
        return next();
      }
      if (!probe || !QUOTE_SOURCES.includes(probe.source)) return next();

      const user = (req as any).user;
      if (!APPROVER_ROLES.includes(user?.role) && !(req as any).__permGranted) {
        return res.status(403).json({ message: "Forbidden" });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const sr = await client.query(
          `SELECT * FROM material_submissions WHERE id::text = $1 FOR UPDATE`,
          [String(req.params.id)],
        );
        const sub = sr.rows[0];
        if (!sub || sub.approved !== null) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            message: sub?.approved === true ? "This request has already been approved." : "This request is no longer pending.",
          });
        }
        if (user?.role !== "admin" && sub.submitted_by && String(sub.submitted_by) === String(user?.id)) {
          await client.query("ROLLBACK");
          return res.status(403).json({ message: "You cannot approve your own quote material request." });
        }

        const rate = Number(sub.rate);
        if (!Number.isFinite(rate) || rate <= 0) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: "Requested rate is not valid." });
        }

        const shopId = String(sub.shop_id);
        const materialName = String(sub.material_name || "").trim();
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `quote-mat:${shopId}:${norm(materialName)}`,
        ]);

        const resolution = await resolveMaterialMatch(client, {
          materialId: sub.previous_material_id || null,
          name: materialName,
          shopId,
          brandname: sub.brandname || null,
        });

        let materialId: string;
        let previousRateRecorded: number | null = null;
        let createdNew = false;

        if (resolution.existingMaterial) {
          // Reuse existing material ID (never create a duplicate material/association)
          const existingId = String(resolution.existingMaterial.id);
          const lockedRes = await client.query(`SELECT * FROM materials WHERE id::text = $1 FOR UPDATE`, [existingId]);
          const target = lockedRes.rows[0] || resolution.existingMaterial;
          previousRateRecorded = target.rate != null ? Number(target.rate) : null;
          await client.query(`UPDATE materials SET rate = $2 WHERE id::text = $1`, [existingId, rate]);
          materialId = existingId;
        } else {
          // Create the new shop-specific material or brand-new material upon Admin approval
          const base = resolution.baseMaterial || resolution.template || {};
          materialId = randomUUID();
          const approverNameInsert = whoUser(user);
          const codePrefix = sub.source === QUOTE_NEW_MATERIAL_SOURCE ? "QT" : "CUST";
          const codeVal = base.code || `${codePrefix}-${Math.floor(100000 + Math.random() * 900000)}`;
          await client.query(
            `INSERT INTO materials
               (id, name, code, rate, shop_id, unit, category, brandname, modelnumber, subcategory, product,
                technicalspecification, template_id, image, hsn_code, sac_code, approved, is_project_pricing,
                min_quantity, max_quantity, source_submission_id, approved_by, approved_by_name, approved_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true,$17,$18,$19,$20,$21,$22,NOW())`,
            [
              materialId,
              materialName || base.name,
              codeVal,
              rate,
              sub.shop_id,
              sub.unit || base.unit || "pcs",
              sub.category || base.category || null,
              sub.brandname || base.brandname || null,
              sub.modelnumber || base.modelnumber || null,
              sub.subcategory || base.subcategory || null,
              sub.product || base.product || null,
              sub.technicalspecification || base.technicalspecification || null,
              sub.template_id || base.template_id || (resolution.template?.id ?? null),
              sub.image || base.image || null,
              sub.hsn_code || base.hsn_code || null,
              sub.sac_code || base.sac_code || null,
              sub.is_project_pricing === true,
              sub.min_quantity ?? null,
              sub.max_quantity ?? null,
              String(sub.id),
              user?.id ?? null,
              approverNameInsert,
            ],
          );
          createdNew = true;
        }

        const approverName = whoUser(user);
        const upd = await client.query(
          `UPDATE material_submissions
              SET approved = true,
                  approved_by = $2,
                  approved_by_name = $3,
                  approved_at = NOW(),
                  approved_material_id = $4,
                  previous_rate = COALESCE(previous_rate, $5)
            WHERE id::text = $1 AND approved IS NULL
            RETURNING *`,
          [String(sub.id), user?.id ?? null, approverName, materialId, previousRateRecorded],
        );

        // Enrich the append-only material_price_history row written by trg_material_price_history
        try {
          await client.query("SAVEPOINT mph");
          const noteParts = [
            `From Quote ${sub.quote_number || ""}`.trim(),
            sub.quote_vendor_name ? `Vendor: ${sub.quote_vendor_name}` : null,
            `Submitted by: ${sub.requested_by_name || "Unknown"}`,
            `Approved by: ${approverName}`,
          ].filter(Boolean);
          await client.query(
            `UPDATE material_price_history
                SET changed_by = $2,
                    note = $3
              WHERE id = (
                SELECT id FROM material_price_history
                 WHERE material_id = $1 AND changed_by IS NULL
                 ORDER BY changed_at DESC, id DESC
                 LIMIT 1
              )`,
            [materialId, approverName, noteParts.join(" • ")],
          );
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT mph");
        }

        await client.query("COMMIT");
        return res.json({
          submission: upd.rows[0],
          material: { id: materialId, created: createdNew },
          quote_request: true,
        });
      } catch (err: any) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* ignore */
        }
        console.error("[quote-material-approvals] approve error:", err?.message || err);
        return res.status(500).json({ message: "Failed to approve quote material request" });
      } finally {
        client.release();
      }
    },
  );

  // ------------------------------------------------------------------
  // 5. Interceptor: Reject (ONLY for quote_rate_update / quote_shop_material / quote_new_material)
  // ------------------------------------------------------------------
  app.post(
    "/api/material-submissions/:id/reject",
    authMiddleware,
    async (req: Request, res: Response, next: NextFunction) => {
      let probe: any;
      try {
        const r = await query(`SELECT source FROM material_submissions WHERE id::text = $1`, [String(req.params.id)]);
        probe = r.rows[0];
      } catch {
        return next();
      }
      if (!probe || !QUOTE_SOURCES.includes(probe.source)) return next();

      try {
        const user = (req as any).user;
        if (!APPROVER_ROLES.includes(user?.role) && !(req as any).__permGranted) {
          return res.status(403).json({ message: "Forbidden" });
        }
        const reasonText = str(req.body?.reason) || "No reason provided";
        const approverName = whoUser(user);
        // Materials Master is NEVER modified or inserted on rejection.
        const r = await query(
          `UPDATE material_submissions
              SET approved = false,
                  approval_reason = $2,
                  approved_by = $3,
                  approved_by_name = $4,
                  approved_at = NOW()
            WHERE id::text = $1 AND approved IS NULL
            RETURNING *`,
          [String(req.params.id), reasonText, user?.id ?? null, approverName],
        );
        if (!r.rows[0]) {
          return res.status(400).json({ message: "This request is no longer pending." });
        }
        return res.json({ submission: r.rows[0], quote_request: true });
      } catch (err: any) {
        console.error("[quote-material-approvals] reject error:", err?.message || err);
        return res.status(500).json({ message: "Failed to reject quote material request" });
      }
    },
  );

  // ------------------------------------------------------------------
  // 6. Quote Approval History API (preserved inside Materials section)
  // ------------------------------------------------------------------
  app.get(
    "/api/quote-material-approvals/history",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        await ensureQuoteMaterialApprovalColumns();
        const materialId = str(req.query.materialId);
        const status = str(req.query.status) || "all";
        const search = str(req.query.search);
        const limit = Math.min(Math.max(parseInt(String(req.query.limit || "150"), 10) || 150, 1), 500);

        const params: any[] = [QUOTE_SOURCES];
        const where: string[] = [`ms.source = ANY($1::text[])`];

        if (materialId) {
          params.push(materialId);
          where.push(`(ms.previous_material_id = $${params.length} OR ms.approved_material_id = $${params.length})`);
        }
        if (status === "approved") {
          where.push(`ms.approved IS TRUE`);
        } else if (status === "rejected") {
          where.push(`ms.approved IS FALSE`);
        } else if (status === "pending") {
          where.push(`ms.approved IS NULL`);
        } else {
          // By default return decided items (approved/rejected) unless pending requested or materialId filter
          if (!materialId && status !== "all_including_pending") {
            where.push(`ms.approved IS NOT NULL`);
          }
        }
        if (search) {
          params.push(`%${search}%`);
          const p = `$${params.length}`;
          where.push(
            `(COALESCE(ms.material_name, '') ILIKE ${p}
              OR COALESCE(ms.quote_number, '') ILIKE ${p}
              OR COALESCE(ms.quote_vendor_name, '') ILIKE ${p}
              OR COALESCE(ms.requested_shop_name, s.name, '') ILIKE ${p}
              OR COALESCE(ms.requested_by_name, u.full_name, u.username, '') ILIKE ${p})`,
          );
        }

        params.push(limit);
        const out = await query(
          `SELECT ms.id::text AS id,
                  ms.source,
                  ms.approved,
                  CASE
                    WHEN ms.approved IS TRUE THEN 'approved'
                    WHEN ms.approved IS FALSE THEN 'rejected'
                    ELSE 'pending'
                  END AS status,
                  COALESCE(ms.approved_material_id, ms.previous_material_id) AS material_id,
                  ms.previous_material_id,
                  ms.approved_material_id,
                  COALESCE(m.name, ms.material_name) AS material_name,
                  m.code AS material_code,
                  ms.unit,
                  ms.category,
                  ms.shop_id::text AS shop_id,
                  COALESCE(s.name, ms.requested_shop_name) AS shop_name,
                  ms.quote_id,
                  ms.quote_item_id,
                  ms.quote_number,
                  ms.quote_title,
                  ms.quote_vendor_name,
                  ms.previous_rate,
                  ms.rate AS requested_rate,
                  COALESCE(ms.requested_by_name, u.full_name, u.username, 'Unknown') AS submitted_by_name,
                  ms.submitted_at,
                  ms.approved_by_name,
                  ms.approved_at,
                  ms.approval_reason
             FROM material_submissions ms
             LEFT JOIN shops s ON s.id = ms.shop_id
             LEFT JOIN users u ON u.id::text = ms.submitted_by::text
             LEFT JOIN materials m ON m.id::text = COALESCE(ms.approved_material_id, ms.previous_material_id)
            WHERE ${where.join(" AND ")}
            ORDER BY COALESCE(ms.approved_at, ms.submitted_at, ms.created_at) DESC
            LIMIT $${params.length}`,
          params,
        );

        res.json({ history: out.rows });
      } catch (err: any) {
        console.error("[quote-material-approvals] history error:", err?.message || err);
        res.status(500).json({ message: "Failed to load quote material approval history" });
      }
    },
  );

  console.log("[quote-material-approvals] routes registered");
}
