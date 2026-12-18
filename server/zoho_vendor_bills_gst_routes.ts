import type { Express, Request, Response } from "express";
import fs from "fs";
import { authMiddleware, requireRole } from "./middleware";
import { ZohoReportError } from "./zoho/reports_service";
import {
  buildMonthlyGstPackageZip,
  buildMonthlyGstSuite,
  buildPeriodBillsReportTable,
  checkBillAttachmentAgainstPo,
  consumeTempZip,
  fetchZohoBillDocumentPdf,
  getProjectMappingOverview,
  listBillsWithAttachmentsAndPos,
  listMappedProjectBills,
  prepareBillsZip,
  prepareProjectBillsZip,
  reconcileGstr2bAgainstBills,
  removeProjectMapping,
  renderGstTableCsvBuffer,
  renderGstTableExcelBuffer,
  renderGstTablePdfBuffer,
  saveProjectMapping,
} from "./zoho/vendor_bills_gst_service";

function handleErr(res: Response, err: any, fallback: string) {
  if (err instanceof ZohoReportError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error("[zoho-vendor-bills-gst]", fallback, err?.message || err);
  return res.status(500).json({ error: fallback, details: err?.message });
}

export async function registerZohoVendorBillsGstRoutes(app: Express) {
  const guard = [authMiddleware, requireRole("admin", "software_team")];
  const mapGuard = [authMiddleware, requireRole("admin")];

  // 1. Project Mapping (Admin write, Admin/Software Team read)
  app.get("/api/zoho-vendor-bills-gst/projects/mapping", ...guard, async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === "1";
      res.json(await getProjectMappingOverview(refresh));
    } catch (err) {
      handleErr(res, err, "Failed to load project mappings");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/projects/mapping", ...mapGuard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const out = await saveProjectMapping({
        boqProjectId: String(b.boqProjectId || ""),
        zohoProjectId: String(b.zohoProjectId || ""),
        mappedBy: req.user?.username || req.user?.id || "Admin",
        confirmReassign: Boolean(b.confirmReassign),
      });
      res.json({ ok: true, mapping: out });
    } catch (err) {
      handleErr(res, err, "Failed to save project mapping");
    }
  });

  app.delete("/api/zoho-vendor-bills-gst/projects/mapping/:boqProjectId", ...mapGuard, async (req: Request, res: Response) => {
    try {
      res.json({ ok: true, ...(await removeProjectMapping(String(req.params.boqProjectId))) });
    } catch (err) {
      handleErr(res, err, "Failed to remove project mapping");
    }
  });

  // 2. Project-Wise & Period-Wise Vendor Bills, Attachment ZIP & Bills Register Export
  app.get("/api/zoho-vendor-bills-gst/bills/by-period", ...guard, async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string>;
      const scope = q.scope === "project" ? "project" : "all";
      res.json(
        await listBillsWithAttachmentsAndPos({
          scope,
          boqProjectId: q.boqProjectId ? String(q.boqProjectId) : undefined,
          financialYear: q.financialYear,
          month: q.month,
          fromDate: q.fromDate,
          toDate: q.toDate,
          allDates: q.allDates === "1",
          refresh: q.refresh === "1",
        })
      );
    } catch (err) {
      handleErr(res, err, "Failed to retrieve vendor bills for period");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/bills/by-period/download-zip", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const onlyBillIds = Array.isArray(b.onlyBillIds) ? b.onlyBillIds.map(String) : undefined;
      const out = await prepareBillsZip({
        scope: b.scope === "project" ? "project" : "all",
        boqProjectId: b.boqProjectId ? String(b.boqProjectId) : undefined,
        financialYear: b.financialYear,
        month: b.month,
        fromDate: b.fromDate,
        toDate: b.toDate,
        allDates: Boolean(b.allDates),
        userId: String(req.user?.id || req.user?.username || "user"),
        onlyBillIds,
        includeReportInZip: b.includeReportInZip !== false,
      });
      res.json(out);
    } catch (err) {
      handleErr(res, err, "Failed to package period vendor bill attachments");
    }
  });

  app.get("/api/zoho-vendor-bills-gst/bills/by-period/export", ...guard, async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string>;
      const format = (q.format || "xlsx").toLowerCase();
      const listing = await listBillsWithAttachmentsAndPos({
        scope: q.scope === "project" ? "project" : "all",
        boqProjectId: q.boqProjectId ? String(q.boqProjectId) : undefined,
        financialYear: q.financialYear,
        month: q.month,
        fromDate: q.fromDate,
        toDate: q.toDate,
        allDates: q.allDates === "1",
      });
      const tbl = buildPeriodBillsReportTable(listing);
      const tag = listing.period
        ? `${listing.period.monthName}_${listing.period.calendarYear}`
        : new Date().toISOString().slice(0, 10);
      const baseName = `Vendor_Bills_Register_${tag}`;

      if (format === "pdf") {
        const buf = renderGstTablePdfBuffer(tbl);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${baseName}.pdf"`);
        return res.send(buf);
      }
      if (format === "csv") {
        const buf = renderGstTableCsvBuffer(tbl);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${baseName}.csv"`);
        return res.send(buf);
      }
      const buf = renderGstTableExcelBuffer(tbl);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.xlsx"`);
      return res.send(buf);
    } catch (err) {
      handleErr(res, err, "Failed to export vendor bills register");
    }
  });

  app.get("/api/zoho-vendor-bills-gst/projects/:boqProjectId/bills", ...guard, async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string>;
      if (q.fromDate || q.toDate || q.month || q.financialYear || q.refresh === "1") {
        return res.json(
          await listBillsWithAttachmentsAndPos({
            scope: "project",
            boqProjectId: String(req.params.boqProjectId),
            financialYear: q.financialYear,
            month: q.month,
            fromDate: q.fromDate,
            toDate: q.toDate,
            refresh: q.refresh === "1",
          })
        );
      }
      res.json(await listMappedProjectBills(String(req.params.boqProjectId)));
    } catch (err) {
      handleErr(res, err, "Failed to retrieve vendor bills for mapped project");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/projects/:boqProjectId/download-zip", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const onlyBillIds = Array.isArray(b.onlyBillIds) ? b.onlyBillIds.map(String) : undefined;
      const out = await prepareProjectBillsZip({
        boqProjectId: String(req.params.boqProjectId),
        userId: String(req.user?.id || req.user?.username || "user"),
        onlyBillIds,
        financialYear: b.financialYear,
        month: b.month,
        fromDate: b.fromDate,
        toDate: b.toDate,
        includeReportInZip: Boolean(b.includeReportInZip),
      });
      res.json(out);
    } catch (err) {
      handleErr(res, err, "Failed to package vendor bill attachments");
    }
  });

  app.get("/api/zoho-vendor-bills-gst/bills/:billId/pdf", ...guard, async (req: Request, res: Response) => {
    try {
      const { filename, buffer } = await fetchZohoBillDocumentPdf(String(req.params.billId));
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      handleErr(res, err, "Failed to download Zoho bill PDF");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/bills/:billId/check-attachment-po", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const result = await checkBillAttachmentAgainstPo({
        billId: String(req.params.billId),
        boqProjectId: b.boqProjectId ? String(b.boqProjectId) : undefined,
        poId: b.poId ? String(b.poId) : undefined,
      });
      res.json(result);
    } catch (err) {
      handleErr(res, err, "Failed to compare vendor attachment against PO");
    }
  });

  // 3. Monthly GST Reports Dashboard & Data
  app.get("/api/zoho-vendor-bills-gst/gst/monthly", ...guard, async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string>;
      const suite = await buildMonthlyGstSuite(
        {
          financialYear: q.financialYear,
          month: q.month,
          fromDate: q.fromDate,
          toDate: q.toDate,
        },
        q.refresh === "1"
      );
      res.json({
        period: suite.period,
        dashboard: suite.dashboard,
        reports: suite.reports,
      });
    } catch (err) {
      handleErr(res, err, "Failed to generate monthly GST reports");
    }
  });

  app.get("/api/zoho-vendor-bills-gst/gst/monthly/:reportKey/export", ...guard, async (req: Request, res: Response) => {
    try {
      const q = req.query as Record<string, string>;
      const format = (q.format || "xlsx").toLowerCase();
      const suite = await buildMonthlyGstSuite(
        {
          financialYear: q.financialYear,
          month: q.month,
          fromDate: q.fromDate,
          toDate: q.toDate,
        },
        false
      );
      const tbl = suite.reports[String(req.params.reportKey)];
      if (!tbl) return res.status(404).json({ error: "Unknown GST report key" });

      const tag = `${suite.period.monthName}_${suite.period.calendarYear}_${suite.period.fyLabel.replace(/\s+/g, "_")}`;
      const baseName = `${tbl.reportKey}_${tag}`;

      if (format === "pdf") {
        const buf = renderGstTablePdfBuffer(tbl);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${baseName}.pdf"`);
        return res.send(buf);
      }
      if (format === "csv") {
        const buf = renderGstTableCsvBuffer(tbl);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${baseName}.csv"`);
        return res.send(buf);
      }
      const buf = renderGstTableExcelBuffer(tbl);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.xlsx"`);
      return res.send(buf);
    } catch (err) {
      handleErr(res, err, "Failed to export GST report");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/gst/monthly/package-zip", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const out = await buildMonthlyGstPackageZip({
        financialYear: b.financialYear,
        month: b.month,
        fromDate: b.fromDate,
        toDate: b.toDate,
        userId: String(req.user?.id || req.user?.username || "user"),
        gstr2bReconcileRows: Array.isArray(b.gstr2bReconcileRows) ? b.gstr2bReconcileRows : undefined,
      });
      res.json(out);
    } catch (err) {
      handleErr(res, err, "Failed to generate Monthly GST ZIP package");
    }
  });

  app.post("/api/zoho-vendor-bills-gst/gst/gstr2b/reconcile", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.rows)) {
        return res.status(400).json({ error: "Uploaded GSTR-2B rows array is required." });
      }
      const out = await reconcileGstr2bAgainstBills({
        financialYear: b.financialYear,
        month: b.month,
        fromDate: b.fromDate,
        toDate: b.toDate,
        gstr2bRows: b.rows,
      });
      res.json(out);
    } catch (err) {
      handleErr(res, err, "Failed to reconcile GSTR-2B data");
    }
  });

  // 4. Controlled, Authenticated Temp ZIP Download (auto-deletes after transfer)
  app.get("/api/zoho-vendor-bills-gst/downloads/:token", ...guard, async (req: Request, res: Response) => {
    try {
      const userId = String(req.user?.id || req.user?.username || "user");
      const meta = consumeTempZip(String(req.params.token), userId);
      if (!meta) {
        return res.status(404).json({ error: "Download link expired or not found. Please regenerate the ZIP." });
      }
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${meta.filename}"`);
      res.setHeader("Content-Length", String(meta.sizeBytes));
      const stream = fs.createReadStream(meta.filePath);
      stream.on("close", () => {
        fs.promises.unlink(meta.filePath).catch(() => {});
      });
      stream.pipe(res);
    } catch (err) {
      handleErr(res, err, "Failed to download ZIP archive");
    }
  });

  console.log("[zoho-vendor-bills-gst] Additive Vendor Bills & GST routes registered ✓");
}
