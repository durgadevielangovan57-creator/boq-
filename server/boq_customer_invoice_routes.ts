import type { Express, Request, Response } from "express";
import { authMiddleware, requireRole } from "./middleware";
import {
  BoqInvoiceError,
  deleteBoqProgressDraft,
  duplicateBoqProgressDraft,
  getBoqProgressDraft,
  getProjectBillingWorkspace,
  listBoqProgressDrafts,
  listProjectsForCustomerBilling,
  renderProgressDraftPdfBuffer,
  saveBoqProgressDraft,
  sendDraftToZohoBooks,
} from "./boq_customer_invoice_service";

const ALLOWED_ROLES = ["admin", "software_team", "finance_team"] as const;

function handleErr(res: Response, err: any, fallback: string) {
  if (err instanceof BoqInvoiceError) {
    return res.status(err.status).json({ message: err.message, code: err.code });
  }
  console.error("[boq-customer-invoices]", fallback, err?.message || err);
  return res.status(500).json({ message: fallback, details: err?.message });
}

export async function registerBoqCustomerInvoiceRoutes(app: Express) {
  const guard = [authMiddleware, requireRole(...ALLOWED_ROLES)];

  // 1. Projects with Finalized BOQ & Site Report Summary
  app.get("/api/boq-customer-invoices/projects", ...guard, async (_req: Request, res: Response) => {
    try {
      const projects = await listProjectsForCustomerBilling();
      res.json({ projects });
    } catch (err) {
      handleErr(res, err, "Failed to load projects for BOQ customer billing");
    }
  });

  // 2. Finalized BOQ + Site Report Progress + Prev/Remaining Workspace for a Project
  app.get(
    "/api/boq-customer-invoices/projects/:projectId/workspace",
    ...guard,
    async (req: Request, res: Response) => {
      try {
        const q = req.query as Record<string, string>;
        const data = await getProjectBillingWorkspace({
          projectId: String(req.params.projectId),
          versionId: q.versionId ? String(q.versionId) : undefined,
          excludeDraftId: q.excludeDraftId ? String(q.excludeDraftId) : undefined,
        });
        res.json(data);
      } catch (err) {
        handleErr(res, err, "Failed to load project BOQ billing workspace");
      }
    }
  );

  // 3. List Saved Local Customer Invoice Drafts
  app.get("/api/boq-customer-invoices/drafts", ...guard, async (req: Request, res: Response) => {
    try {
      const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
      const drafts = await listBoqProgressDrafts(projectId);
      res.json({ drafts });
    } catch (err) {
      handleErr(res, err, "Failed to load customer invoice drafts");
    }
  });

  // 4. Single Draft Detail
  app.get("/api/boq-customer-invoices/drafts/:id", ...guard, async (req: Request, res: Response) => {
    try {
      res.json(await getBoqProgressDraft(String(req.params.id)));
    } catch (err) {
      handleErr(res, err, "Failed to load invoice draft");
    }
  });

  // 5. Save New Draft Entirely Inside BOQ
  app.post("/api/boq-customer-invoices/drafts", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const draft = await saveBoqProgressDraft({
        ...b,
        userName: req.user?.username || "User",
      });
      res.status(201).json({ ok: true, draft });
    } catch (err) {
      handleErr(res, err, "Failed to save customer invoice draft");
    }
  });

  // 6. Update Saved Local Draft
  app.put("/api/boq-customer-invoices/drafts/:id", ...guard, async (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const draft = await saveBoqProgressDraft({
        ...b,
        id: String(req.params.id),
        userName: req.user?.username || "User",
      });
      res.json({ ok: true, draft });
    } catch (err) {
      handleErr(res, err, "Failed to update customer invoice draft");
    }
  });

  // 7. Duplicate Local Draft (for next RA / milestone)
  app.post(
    "/api/boq-customer-invoices/drafts/:id/duplicate",
    ...guard,
    async (req: Request, res: Response) => {
      try {
        const draft = await duplicateBoqProgressDraft(
          String(req.params.id),
          req.user?.username || "User"
        );
        res.status(201).json({ ok: true, draft });
      } catch (err) {
        handleErr(res, err, "Failed to duplicate customer invoice draft");
      }
    }
  );

  // 8. Delete Unpushed Local Draft
  app.delete("/api/boq-customer-invoices/drafts/:id", ...guard, async (req: Request, res: Response) => {
    try {
      res.json(await deleteBoqProgressDraft(String(req.params.id)));
    } catch (err) {
      handleErr(res, err, "Failed to delete customer invoice draft");
    }
  });

  // 9. Export Clean Black & White Draft Invoice PDF (Offline inside BOQ)
  app.get("/api/boq-customer-invoices/drafts/:id/pdf", ...guard, async (req: Request, res: Response) => {
    try {
      const { filename, buffer } = await renderProgressDraftPdfBuffer(String(req.params.id));
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      handleErr(res, err, "Failed to render draft invoice PDF");
    }
  });

  // 10. Explicit Manual Sync: "Send to Zoho Books" (NEVER called automatically)
  app.post(
    "/api/boq-customer-invoices/drafts/:id/send-to-zoho",
    ...guard,
    async (req: Request, res: Response) => {
      try {
        const b = req.body || {};
        const result = await sendDraftToZohoBooks({
          draftId: String(req.params.id),
          customerId: b.customerId ? String(b.customerId) : undefined,
          customerName: b.customerName ? String(b.customerName) : undefined,
          taxId: b.taxId ? String(b.taxId) : undefined,
          markAsSent: Boolean(b.markAsSent),
          userName: req.user?.username || "User",
        });
        res.json(result);
      } catch (err) {
        handleErr(res, err, "Failed to send draft invoice to Zoho Books");
      }
    }
  );

  console.log("[boq-customer-invoices] Additive BOQ Customer Invoice Automation routes registered ✓");
}
