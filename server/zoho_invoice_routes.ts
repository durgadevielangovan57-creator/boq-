import type { Express, Request, Response } from "express";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { isZohoConfigured, getZohoAccessToken } from "./zoho/token_service";
import {
    zohoApiRequest,
    ZOHO_BOOKS_API_DOMAIN,
    ZOHO_BOOKS_ORGANIZATION_ID,
} from "./zoho/api_client";
import { listZohoTaxes } from "./zoho/item_matching";

/**
 * =====================================================================
 * BOQ -> ZOHO BOOKS INVOICES (isolated, additive module)
 * ---------------------------------------------------------------------
 * - Brand-new file. Does NOT modify any existing route, table, column or
 *   the Purchase Order -> Zoho sync. It only REUSES the existing Zoho
 *   token service / API client (read-only reuse).
 * - Only ONE new table (boq_invoice_drafts, created IF NOT EXISTS) for local
 *   drafts. Zoho Books is the single source of truth for real invoices; this module is a thin, authenticated proxy so the
 *   BOQ app can list / create / send / record payments / download PDFs.
 * - The BOQ project is linked to the invoice through Zoho's own
 *   `reference_number` field (the project name) - nothing stored locally.
 * - Reads boq_projects (SELECT only) to offer a project dropdown.
 *
 * Endpoints (all under /api/zoho-books, all require auth + finance roles):
 *   GET  /invoices                 list (status / search / page)
 *   GET  /invoices/:id             detail
 *   POST /invoices                 create (draft; optionally mark sent)
 *   PUT  /invoices/:id             edit invoice
 *   DELETE /invoices/:id           delete (Zoho only allows this for drafts)
 *   POST /invoices/:id/send        mark as sent / email (custom subject+body)
 *   POST /invoices/:id/draft       revert a sent invoice to draft
 *   POST /invoices/:id/reminder    payment reminder email
 *   POST /invoices/:id/void        void an invoice
 *   POST /invoices/:id/payments    record a customer payment
 *   GET  /invoices/:id/pdf         download PDF
 *   GET  /invoice-customers/search search Zoho customers
 *   GET  /invoice-customers/:id    customer defaults (GST, place, terms)
 *   POST /invoice-customers        quick-create a customer in Zoho
 *   GET  /invoice-items/search     search Zoho items (rate/tax/HSN/unit)
 *   GET  /invoice-taxes            Zoho tax list
 *   GET  /invoice-projects         BOQ projects (read-only)
 *   --- local drafts (only table: boq_invoice_drafts) ---
 *   GET/POST        /invoice-drafts
 *   GET/PUT/DELETE  /invoice-drafts/:id
 *   POST            /invoice-drafts/:id/push   move draft into Zoho Books
 * =====================================================================
 */

const INVOICE_ROLES = ["admin", "software_team", "finance_team"] as const;

function configError(res: Response): boolean {
    if (!isZohoConfigured()) {
        res.status(503).json({
            message: "Zoho Books authentication failed. Please contact the administrator.",
        });
        return true;
    }
    if (!ZOHO_BOOKS_ORGANIZATION_ID) {
        res.status(503).json({
            message: "Zoho Books is not fully configured. Please contact the administrator.",
        });
        return true;
    }
    return false;
}

function fail(res: Response, err: any, fallback: string) {
    const msg = String(err?.message || "");
    if (msg === "ZOHO_NOT_CONFIGURED" || msg === "ZOHO_AUTH_FAILED") {
        return res.status(503).json({
            message: "Zoho Books authentication failed. Please contact the administrator.",
        });
    }
    console.error("[zoho-invoices]", fallback, msg);
    return res.status(500).json({ message: fallback });
}

function zohoFail(res: Response, r: { status: number; data: any }, fallback: string) {
    const status = r.status >= 400 && r.status < 600 ? r.status : 502;
    return res.status(status).json({
        message: r.data?.message || fallback,
        zohoCode: r.data?.code,
    });
}

const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const isoDate = (v: any) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

function mapInvoiceRow(i: any) {
    return {
        invoiceId: String(i.invoice_id),
        invoiceNumber: i.invoice_number,
        customerId: i.customer_id,
        customerName: i.customer_name,
        status: i.status,
        date: i.date,
        dueDate: i.due_date,
        referenceNumber: i.reference_number || "",
        total: num(i.total),
        balance: num(i.balance),
        currencyCode: i.currency_code || "INR",
        isEmailed: !!i.is_emailed,
    };
}

// One small table: local invoice DRAFTS (form saved as JSONB). Created on
// startup with IF NOT EXISTS - no change to existing tables or migrations.
async function ensureDraftTable() {
    await query(`
        CREATE TABLE IF NOT EXISTS boq_invoice_drafts (
            id TEXT PRIMARY KEY,
            customer_id TEXT NOT NULL,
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

export async function registerZohoInvoiceRoutes(app: Express) {
    const guard = [authMiddleware, requireRole(...INVOICE_ROLES)];
    try {
        await ensureDraftTable();
    } catch (e: any) {
        console.error("[zoho-invoices] could not ensure draft table:", e?.message);
    }

    // ---- List ----------------------------------------------------------
    app.get("/api/zoho-books/invoices", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const params = new URLSearchParams();
            const status = String(req.query.status || "").trim();
            const search = String(req.query.search || "").trim();
            const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
            const allowed = ["sent", "draft", "overdue", "paid", "void", "unpaid", "partially_paid", "viewed"];
            if (status && allowed.includes(status)) params.set("status", status);
            if (search) params.set("search_text", search);
            params.set("page", String(page));
            params.set("per_page", "25");
            params.set("sort_column", "date");
            params.set("sort_order", "D");

            const r = await zohoApiRequest(`/invoices?${params.toString()}`);
            if (!r.ok) return zohoFail(res, r, "Failed to load invoices from Zoho Books.");

            const list: any[] = Array.isArray(r.data?.invoices) ? r.data.invoices : [];
            res.json({
                invoices: list.map(mapInvoiceRow),
                page,
                hasMore: !!r.data?.page_context?.has_more_page,
            });
        } catch (err) {
            fail(res, err, "Failed to load invoices.");
        }
    });

    // ---- Lookups (declared before /:id routes) -------------------------
    app.get("/api/zoho-books/invoice-customers/search", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const q = String(req.query.q || "").trim();
            if (!q) return res.json({ customers: [] });
            const r = await zohoApiRequest(
                `/contacts?contact_type=customer&contact_name_contains=${encodeURIComponent(q)}&per_page=25`
            );
            if (!r.ok) return zohoFail(res, r, "Customer search failed.");
            const contacts: any[] = Array.isArray(r.data?.contacts) ? r.data.contacts : [];
            res.json({
                customers: contacts.map((c) => ({
                    id: String(c.contact_id),
                    name: c.contact_name,
                    company: c.company_name || "",
                    email: c.email || "",
                    gstin: c.gst_no || "",
                })),
            });
        } catch (err) {
            fail(res, err, "Customer search failed.");
        }
    });

    app.get("/api/zoho-books/invoice-taxes", ...guard, async (_req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const t = await listZohoTaxes();
            if (!t.ok) return res.status(502).json({ message: t.message || "Failed to load taxes." });
            res.json({
                taxes: t.taxes.map((x) => ({ id: x.taxId, name: x.taxName, percentage: x.taxPercentage })),
            });
        } catch (err) {
            fail(res, err, "Failed to load taxes.");
        }
    });

    // Read-only: offer BOQ projects in the "link to project" dropdown.
    app.get("/api/zoho-books/invoice-projects", ...guard, async (_req: Request, res: Response) => {
        try {
            const r = await query(
                `SELECT id, name, client FROM boq_projects ORDER BY created_at DESC LIMIT 500`
            );
            res.json({ projects: r.rows });
        } catch {
            res.json({ projects: [] });
        }
    });

    // ---- Customer defaults / quick-create / item search -----------------
    app.get("/api/zoho-books/invoice-customers/:id", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/contacts/${encodeURIComponent(req.params.id)}`);
            if (!r.ok) return zohoFail(res, r, "Failed to load customer.");
            const c = r.data?.contact || {};
            res.json({
                id: String(c.contact_id),
                name: c.contact_name,
                email: c.email || c.contact_persons?.[0]?.email || "",
                gstTreatment: c.gst_treatment || "",
                gstin: c.gst_no || "",
                placeOfSupply: c.place_of_contact || "",
                paymentTerms: num(c.payment_terms),
            });
        } catch (err) {
            fail(res, err, "Failed to load customer.");
        }
    });

    app.post("/api/zoho-books/invoice-customers", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const b = req.body || {};
            const name = String(b.name || "").trim();
            if (!name) return res.status(400).json({ message: "Customer name is required." });
            const payload: any = { contact_name: name, contact_type: "customer" };
            if (b.company) payload.company_name = String(b.company).trim();
            if (b.gstTreatment) payload.gst_treatment = String(b.gstTreatment);
            if (b.gstin) payload.gst_no = String(b.gstin).trim().toUpperCase();
            if (b.placeOfSupply) payload.place_of_contact = String(b.placeOfSupply);
            if (b.email) payload.contact_persons = [{ first_name: name.slice(0, 50), email: String(b.email).trim(), is_primary_contact: true }];
            const r = await zohoApiRequest(`/contacts`, { method: "POST", body: payload });
            if (!r.ok) return zohoFail(res, r, "Zoho Books rejected the customer.");
            const c = r.data?.contact || {};
            res.status(201).json({ id: String(c.contact_id), name: c.contact_name, email: b.email || "", company: c.company_name || "", gstin: c.gst_no || "" });
        } catch (err) {
            fail(res, err, "Failed to create customer.");
        }
    });

    app.get("/api/zoho-books/invoice-items/search", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const q = String(req.query.q || "").trim();
            if (!q) return res.json({ items: [] });
            const r = await zohoApiRequest(`/items?name_contains=${encodeURIComponent(q)}&per_page=25`);
            if (!r.ok) return zohoFail(res, r, "Item search failed.");
            const items: any[] = Array.isArray(r.data?.items) ? r.data.items : [];
            res.json({
                items: items.map((i) => ({
                    itemId: String(i.item_id),
                    name: i.name,
                    description: i.description || "",
                    rate: num(i.rate),
                    unit: i.unit || "",
                    taxId: i.tax_id ? String(i.tax_id) : "",
                    hsn: i.hsn_or_sac || "",
                })),
            });
        } catch (err) {
            fail(res, err, "Item search failed.");
        }
    });

    // ---- Shared payload builder (create + edit) --------------------------
    const buildPayload = (b: any): { error?: string; payload?: any; invoiceNumber?: string } => {
        const customerId = String(b.customerId || "").trim();
        if (!customerId) return { error: "Please select a customer." };
        const lineItems = (Array.isArray(b.lineItems) ? b.lineItems : [])
            .map((l: any) => {
                const li: any = {
                    name: String(l.name || "").trim(),
                    description: String(l.description || "").trim(),
                    quantity: num(l.quantity),
                    rate: num(l.rate),
                };
                if (l.itemId) li.item_id = String(l.itemId);
                if (l.unit) li.unit = String(l.unit).trim();
                if (l.taxId) li.tax_id = String(l.taxId);
                if (l.hsn) li.hsn_or_sac = String(l.hsn).trim();
                if (num(l.discount) > 0) li.discount = `${num(l.discount)}%`;
                return li;
            })
            .filter((l: any) => l.name && l.quantity > 0);
        if (lineItems.length === 0) return { error: "Add at least one line item with a name and quantity." };

        const payload: any = { customer_id: customerId, line_items: lineItems };
        const date = isoDate(b.date);
        const dueDate = isoDate(b.dueDate);
        if (date) payload.date = date;
        if (b.paymentTerms !== undefined && b.paymentTerms !== "" && Number.isFinite(Number(b.paymentTerms))) {
            payload.payment_terms = Number(b.paymentTerms);
        } else if (dueDate) payload.due_date = dueDate;

        const order = String(b.orderNumber || "").trim();
        const project = String(b.projectName || "").trim();
        // Zoho's "Order Number" field doubles as our project link when no PO/order no. is given.
        const reference = order || project;
        if (reference) payload.reference_number = reference.slice(0, 100);
        let notes = String(b.notes || "");
        if (order && project) notes = `Project: ${project}${notes ? "\n" + notes : ""}`;
        if (notes) payload.notes = notes.slice(0, 5000);
        if (b.terms) payload.terms = String(b.terms).slice(0, 5000);
        if (b.salespersonName) payload.salesperson_name = String(b.salespersonName).slice(0, 100);

        // Discount (invoice level), shipping, adjustment
        if (num(b.discountValue) > 0) {
            payload.discount = b.discountType === "amount" ? num(b.discountValue) : `${num(b.discountValue)}%`;
            payload.discount_type = "entity_level";
            payload.is_discount_before_tax = b.discountBeforeTax !== false;
        }
        if (num(b.shippingCharge) !== 0) payload.shipping_charge = num(b.shippingCharge);
        if (num(b.adjustment) !== 0) {
            payload.adjustment = num(b.adjustment);
            payload.adjustment_description = String(b.adjustmentLabel || "Adjustment").slice(0, 100);
        }

        // GST (India) options
        if (b.gstTreatment) payload.gst_treatment = String(b.gstTreatment);
        if (b.placeOfSupply) payload.place_of_supply = String(b.placeOfSupply);
        if (b.taxInclusive === true) payload.is_inclusive_tax = true;

        const invoiceNumber = String(b.invoiceNumber || "").trim();
        if (invoiceNumber) payload.invoice_number = invoiceNumber.slice(0, 50);
        return { payload, invoiceNumber };
    };

    // ---- Detail --------------------------------------------------------
    app.get("/api/zoho-books/invoices/:id", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}`);
            if (!r.ok) return zohoFail(res, r, "Failed to load invoice.");
            const i = r.data?.invoice || {};
            const discRaw = String(i.discount ?? "");
            res.json({
                ...mapInvoiceRow(i),
                subTotal: num(i.sub_total),
                taxTotal: num(i.tax_total),
                shippingCharge: num(i.shipping_charge),
                adjustment: num(i.adjustment),
                adjustmentLabel: i.adjustment_description || "",
                discountValue: num(i.discount_percent) > 0 ? num(i.discount_percent) : num(String(i.discount ?? "0").replace("%", "")),
                discountType: num(i.discount_percent) > 0 || discRaw.includes("%") ? "percent" : "amount",
                discountBeforeTax: i.is_discount_before_tax !== false,
                notes: i.notes || "",
                terms: i.terms || "",
                paymentTerms: i.payment_terms ?? "",
                paymentTermsLabel: i.payment_terms_label || "",
                salespersonName: i.salesperson_name || "",
                gstTreatment: i.gst_treatment || "",
                placeOfSupply: i.place_of_supply || "",
                taxInclusive: !!i.is_inclusive_tax,
                email: i.contact_persons_details?.[0]?.email || i.email || "",
                lineItems: (i.line_items || []).map((l: any) => ({
                    itemId: l.item_id ? String(l.item_id) : "",
                    name: l.name,
                    description: l.description || "",
                    quantity: num(l.quantity),
                    unit: l.unit || "",
                    rate: num(l.rate),
                    discount: num(String(l.discount ?? "0").replace("%", "")),
                    hsn: l.hsn_or_sac || "",
                    taxId: l.tax_id ? String(l.tax_id) : "",
                    taxName: l.tax_name || "",
                    itemTotal: num(l.item_total),
                })),
                payments: (i.payments || []).map((p: any) => ({
                    paymentId: p.payment_id,
                    date: p.date,
                    mode: p.payment_mode,
                    amount: num(p.amount),
                    reference: p.reference_number || "",
                })),
            });
        } catch (err) {
            fail(res, err, "Failed to load invoice.");
        }
    });

    // ---- Create --------------------------------------------------------
    app.post("/api/zoho-books/invoices", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const built = buildPayload(req.body || {});
            if (built.error) return res.status(400).json({ message: built.error });
            const qs = built.invoiceNumber ? "?ignore_auto_number_generation=true" : "";
            const r = await zohoApiRequest(`/invoices${qs}`, { method: "POST", body: built.payload });
            if (!r.ok) return zohoFail(res, r, "Zoho Books rejected the invoice.");
            const inv = r.data?.invoice || {};
            let marked = false;
            if (req.body?.markAsSent === true && inv.invoice_id) {
                const s = await zohoApiRequest(`/invoices/${inv.invoice_id}/status/sent`, { method: "POST" });
                marked = s.ok;
            }
            console.log(`[zoho-invoices] created invoice ${inv.invoice_number} by ${req.user?.username}`);
            res.status(201).json({ invoiceId: String(inv.invoice_id), invoiceNumber: inv.invoice_number, total: num(inv.total), markedAsSent: marked });
        } catch (err) {
            fail(res, err, "Failed to create invoice.");
        }
    });

    // ---- Edit ----------------------------------------------------------
    app.put("/api/zoho-books/invoices/:id", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const built = buildPayload(req.body || {});
            if (built.error) return res.status(400).json({ message: built.error });
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}`, { method: "PUT", body: built.payload });
            if (!r.ok) return zohoFail(res, r, "Zoho Books rejected the changes.");
            console.log(`[zoho-invoices] updated invoice ${req.params.id} by ${req.user?.username}`);
            res.json({ ok: true, invoiceNumber: r.data?.invoice?.invoice_number });
        } catch (err) {
            fail(res, err, "Failed to update invoice.");
        }
    });

    // ---- Delete (drafts) -------------------------------------------------
    app.delete("/api/zoho-books/invoices/:id", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}`, { method: "DELETE" });
            if (!r.ok) return zohoFail(res, r, "Failed to delete invoice. Only draft invoices can be deleted.");
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to delete invoice.");
        }
    });

    // ---- Back to draft / payment reminder -------------------------------
    app.post("/api/zoho-books/invoices/:id/draft", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}/status/draft`, { method: "POST" });
            if (!r.ok) return zohoFail(res, r, "Failed to revert invoice to draft.");
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to revert invoice.");
        }
    });

    app.post("/api/zoho-books/invoices/:id/reminder", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}/paymentreminder`, { method: "POST", body: {} });
            if (!r.ok) return zohoFail(res, r, "Failed to send payment reminder.");
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to send reminder.");
        }
    });

    // ---- Send (mark sent, optionally email) ----------------------------
    app.post("/api/zoho-books/invoices/:id/send", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const id = encodeURIComponent(req.params.id);
            const toEmails: string[] = Array.isArray(req.body?.toEmails)
                ? req.body.toEmails.map((e: any) => String(e).trim()).filter(Boolean)
                : [];
            if (toEmails.length > 0) {
                const r = await zohoApiRequest(`/invoices/${id}/email`, {
                    method: "POST",
                    body: {
                        to_mail_ids: toEmails,
                        send_from_org_email_id: true,
                        ...(req.body?.subject ? { subject: String(req.body.subject).slice(0, 250) } : {}),
                        ...(req.body?.body ? { body: String(req.body.body).slice(0, 5000) } : {}),
                    },
                });
                if (!r.ok) return zohoFail(res, r, "Failed to email the invoice.");
                return res.json({ ok: true, emailed: true });
            }
            const r = await zohoApiRequest(`/invoices/${id}/status/sent`, { method: "POST" });
            if (!r.ok) return zohoFail(res, r, "Failed to mark invoice as sent.");
            res.json({ ok: true, emailed: false });
        } catch (err) {
            fail(res, err, "Failed to send invoice.");
        }
    });

    // ---- Void ----------------------------------------------------------
    app.post("/api/zoho-books/invoices/:id/void", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const r = await zohoApiRequest(`/invoices/${encodeURIComponent(req.params.id)}/status/void`, {
                method: "POST",
            });
            if (!r.ok) return zohoFail(res, r, "Failed to void invoice.");
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to void invoice.");
        }
    });

    // ---- Record payment ------------------------------------------------
    app.post("/api/zoho-books/invoices/:id/payments", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const id = req.params.id;
            const amount = num(req.body?.amount);
            if (amount <= 0) return res.status(400).json({ message: "Enter a payment amount greater than 0." });

            const inv = await zohoApiRequest(`/invoices/${encodeURIComponent(id)}`);
            if (!inv.ok) return zohoFail(res, inv, "Failed to load invoice.");
            const balance = num(inv.data?.invoice?.balance);
            if (amount > balance + 0.001) {
                return res.status(400).json({ message: `Amount exceeds the balance due (${balance.toFixed(2)}).` });
            }

            const payload: any = {
                customer_id: inv.data.invoice.customer_id,
                payment_mode: String(req.body?.mode || "cash").toLowerCase(),
                amount,
                date: isoDate(req.body?.date) || new Date().toISOString().slice(0, 10),
                invoices: [{ invoice_id: id, amount_applied: amount }],
            };
            if (req.body?.reference) payload.reference_number = String(req.body.reference).slice(0, 100);

            const r = await zohoApiRequest(`/customerpayments`, { method: "POST", body: payload });
            if (!r.ok) return zohoFail(res, r, "Zoho Books rejected the payment.");
            res.status(201).json({ ok: true, paymentId: r.data?.payment?.payment_id });
        } catch (err) {
            fail(res, err, "Failed to record payment.");
        }
    });

    // ---- PDF -----------------------------------------------------------
    app.get("/api/zoho-books/invoices/:id/pdf", ...guard, async (req: Request, res: Response) => {
        try {
            if (configError(res)) return;
            const token = await getZohoAccessToken();
            const url = new URL(
                `/books/v3/invoices/${encodeURIComponent(req.params.id)}`,
                ZOHO_BOOKS_API_DOMAIN
            );
            url.searchParams.set("organization_id", ZOHO_BOOKS_ORGANIZATION_ID);
            url.searchParams.set("accept", "pdf");
            const z = await fetch(url.toString(), {
                headers: { Authorization: `Zoho-oauthtoken ${token}` },
            });
            if (!z.ok) return res.status(z.status === 404 ? 404 : 502).json({ message: "Could not fetch invoice PDF." });
            const buf = Buffer.from(await z.arrayBuffer());
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `attachment; filename="invoice-${req.params.id}.pdf"`);
            res.send(buf);
        } catch (err) {
            fail(res, err, "Failed to download invoice PDF.");
        }
    });

    // =====================================================================
    // LOCAL DRAFTS: create/save inside BOQ first, then "Move to Zoho Books".
    // =====================================================================
    const draftRow = (r: any) => ({
        id: r.id,
        customerId: r.customer_id,
        customerName: r.customer_name,
        projectName: r.project_name,
        totalEstimate: num(r.total_estimate),
        status: r.status,
        zohoInvoiceId: r.zoho_invoice_id || null,
        zohoInvoiceNumber: r.zoho_invoice_number || null,
        createdBy: r.created_by,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        pushedAt: r.pushed_at,
    });

    app.get("/api/zoho-books/invoice-drafts", ...guard, async (req: Request, res: Response) => {
        try {
            const st = String(req.query.status || "").trim();
            const r = st === "draft" || st === "pushed"
                ? await query(`SELECT * FROM boq_invoice_drafts WHERE status = $1 ORDER BY updated_at DESC LIMIT 500`, [st])
                : await query(`SELECT * FROM boq_invoice_drafts WHERE status IN ('draft','pushed','pushing') ORDER BY updated_at DESC LIMIT 500`);
            res.json({ drafts: r.rows.map(draftRow) });
        } catch (err) {
            fail(res, err, "Failed to load drafts.");
        }
    });

    app.get("/api/zoho-books/invoice-drafts/:id", ...guard, async (req: Request, res: Response) => {
        try {
            const r = await query(`SELECT * FROM boq_invoice_drafts WHERE id = $1`, [req.params.id]);
            if (!r.rows[0]) return res.status(404).json({ message: "Draft not found." });
            res.json({ ...draftRow(r.rows[0]), form: r.rows[0].form });
        } catch (err) {
            fail(res, err, "Failed to load draft.");
        }
    });

    const cleanForm = (b: any) => ({
        ...b,
        lineItems: Array.isArray(b.lineItems) ? b.lineItems.slice(0, 200) : [],
    });

    app.post("/api/zoho-books/invoice-drafts", ...guard, async (req: Request, res: Response) => {
        try {
            const b = req.body || {};
            if (!String(b.customerId || "").trim()) return res.status(400).json({ message: "Please select a customer." });
            const id = randomUUID();
            await query(
                `INSERT INTO boq_invoice_drafts (id, customer_id, customer_name, project_name, form, total_estimate, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [id, String(b.customerId), String(b.customerName || "").slice(0, 200), String(b.projectName || "").slice(0, 200),
                    JSON.stringify(cleanForm(b)), num(b.totalEstimate), req.user?.username || null]
            );
            res.status(201).json({ id });
        } catch (err) {
            fail(res, err, "Failed to save draft.");
        }
    });

    app.put("/api/zoho-books/invoice-drafts/:id", ...guard, async (req: Request, res: Response) => {
        try {
            const b = req.body || {};
            if (!String(b.customerId || "").trim()) return res.status(400).json({ message: "Please select a customer." });
            const r = await query(
                `UPDATE boq_invoice_drafts
                    SET customer_id=$2, customer_name=$3, project_name=$4, form=$5, total_estimate=$6, updated_at=NOW()
                  WHERE id=$1 AND status='draft' RETURNING id`,
                [req.params.id, String(b.customerId), String(b.customerName || "").slice(0, 200), String(b.projectName || "").slice(0, 200),
                JSON.stringify(cleanForm(b)), num(b.totalEstimate)]
            );
            if (!r.rows[0]) return res.status(409).json({ message: "Draft not found or already moved to Zoho Books." });
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to update draft.");
        }
    });

    app.delete("/api/zoho-books/invoice-drafts/:id", ...guard, async (req: Request, res: Response) => {
        try {
            const r = await query(`DELETE FROM boq_invoice_drafts WHERE id=$1 AND status <> 'pushing' RETURNING id`, [req.params.id]);
            if (!r.rows[0]) return res.status(404).json({ message: "Draft not found." });
            res.json({ ok: true });
        } catch (err) {
            fail(res, err, "Failed to delete draft.");
        }
    });

    // Move a local draft into Zoho Books (creates the invoice there once).
    app.post("/api/zoho-books/invoice-drafts/:id/push", ...guard, async (req: Request, res: Response) => {
        let claimed = false;
        try {
            if (configError(res)) return;
            // Atomically claim the draft so a double-click can't create two invoices.
            const c = await query(
                `UPDATE boq_invoice_drafts SET status='pushing', updated_at=NOW() WHERE id=$1 AND status='draft' RETURNING *`,
                [req.params.id]
            );
            const row = c.rows[0];
            if (!row) return res.status(409).json({ message: "Draft not found or already moved to Zoho Books." });
            claimed = true;

            const form = { ...(row.form || {}), customerId: row.customer_id };
            const built = buildPayload(form);
            if (built.error) {
                await query(`UPDATE boq_invoice_drafts SET status='draft' WHERE id=$1`, [row.id]);
                return res.status(400).json({ message: built.error });
            }
            const qs = built.invoiceNumber ? "?ignore_auto_number_generation=true" : "";
            const r = await zohoApiRequest(`/invoices${qs}`, { method: "POST", body: built.payload });
            if (!r.ok) {
                await query(`UPDATE boq_invoice_drafts SET status='draft' WHERE id=$1`, [row.id]);
                return zohoFail(res, r, "Zoho Books rejected the invoice.");
            }
            const inv = r.data?.invoice || {};
            let marked = false;
            if (req.body?.markAsSent === true && inv.invoice_id) {
                const s2 = await zohoApiRequest(`/invoices/${inv.invoice_id}/status/sent`, { method: "POST" });
                marked = s2.ok;
            }
            await query(
                `UPDATE boq_invoice_drafts SET status='pushed', zoho_invoice_id=$2, zoho_invoice_number=$3, pushed_at=NOW(), updated_at=NOW() WHERE id=$1`,
                [row.id, String(inv.invoice_id), String(inv.invoice_number || "")]
            );
            console.log(`[zoho-invoices] draft ${row.id} moved to Zoho as ${inv.invoice_number} by ${req.user?.username}`);
            res.json({ ok: true, invoiceId: String(inv.invoice_id), invoiceNumber: inv.invoice_number, total: num(inv.total), markedAsSent: marked });
        } catch (err) {
            if (claimed) {
                // Only revert if we never recorded a successful push.
                await query(`UPDATE boq_invoice_drafts SET status='draft' WHERE id=$1 AND status='pushing'`, [req.params.id]).catch(() => { });
            }
            fail(res, err, "Failed to move draft to Zoho Books.");
        }
    });

    console.log("[zoho-invoices] routes registered");
}