import type { Express, Request, Response } from "express";
import { pool } from "./db/client";
import { authMiddleware, requireRole } from "./middleware";
import { isZohoConfigured } from "./zoho/token_service";
import { zohoApiRequest, ZOHO_BOOKS_ORGANIZATION_ID } from "./zoho/api_client";
import {
    type BillsDeps,
    BillsError,
    describeBillsError,
    ensureBillsSchema,
    getBillDetail,
    getSyncOptions,
    parseFromDate,
    pruneUnlinkedBills,
    getLastSync,
    listBills,
    mappingOverview,
    poBilling,
    poLineBilling,
    projectFinancials,
    removeMapping,
    setMapping,
    syncBills,
} from "./zoho/bills_service";

/**
 * =====================================================================
 * ZOHO BOOKS BILLS (isolated, additive, READ-ONLY toward Zoho)
 * ---------------------------------------------------------------------
 * - Reuses the existing Zoho OAuth token service / API client, the
 *   configured organization id and API domain. No token, secret or
 *   Zoho response ever goes to the browser - only our own DB rows.
 * - Only issues GET requests to Zoho (/bills, /bills/:id,
 *   /purchaseorders/:id). Required OAuth scopes: ZohoBooks.bills.READ and
 *   ZohoBooks.purchaseorders.READ (already covered by the existing PO sync
 *   scope). If Zoho answers "not authorized" the admin gets a clear message
 *   to re-authorize; nothing in code requests extra scopes by itself.
 * - Adds only NEW tables (see server/zoho/bills_service.ts). Existing PO
 *   creation / approval / sync routes, PO amounts, vendors, BOQ and project
 *   calculations are not touched.
 *
 * Endpoints (all authenticated):
 *   POST /api/zoho-books/bills/sync               start a background sync
 *   POST /api/zoho-books/bills/sync/cancel        stop the running sync
 *   GET  /api/zoho-books/bills/sync/status        progress + last result
 *   GET  /api/zoho-books/bills                    list (filters: projectId, poId, status, search, unassigned)
 *   GET  /api/zoho-books/bills/project-summary    Approved PO / Billed / Paid / Outstanding / Unbilled per project
 *   GET  /api/zoho-books/bills/po-summary         per-PO billing position
 *   GET  /api/zoho-books/bills/po/:poId/lines     per-PO line billing
 *   GET  /api/zoho-books/bills/mapping            unmapped Zoho projects / unassigned bills (+ suggestions)
 *   POST /api/zoho-books/bills/mapping            explicit mapping (Zoho project -> BOQ project, or bill -> BOQ project)
 *   DELETE /api/zoho-books/bills/mapping          remove a mapping
 *   GET  /api/zoho-books/bills/:id                bill detail (lines + PO / project allocation)
 *   GET  /api/reports/financial/project-bills     project-wise bill expenditure report
 * =====================================================================
 */

const READ_ROLES = ["admin", "software_team", "purchase_team", "finance_team"] as const;
const MAP_ROLES = ["admin", "software_team", "finance_team"] as const;

function buildDeps(): BillsDeps {
    const q = (sql: string, params?: any[]) => pool.query(sql, params);
    return {
        q,
        tx: async (fn) => {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const out = await fn((sql, params) => client.query(sql, params));
                await client.query("COMMIT");
                return out;
            } catch (err) {
                await client.query("ROLLBACK").catch(() => { });
                throw err;
            } finally {
                client.release();
            }
        },
        // GET only: this module never writes to Zoho Books.
        zoho: (path: string) => zohoApiRequest(path),
        log: (msg) => console.log(msg),
    };
}

type Job = { running: boolean; startedAt: string | null; progress: any; lastError: string | null; cancel: boolean };
const job: Job = { running: false, startedAt: null, progress: null, lastError: null, cancel: false };

/** Converts the Reports page's date presets into an inclusive [from, to] pair (YYYY-MM-DD). */
function resolveRange(dateRange?: string, startDate?: string, endDate?: string): { from?: string; to?: string } {
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const today = new Date();
    const dayStart = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
    const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
    const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate()));
    const r = String(dateRange || "").trim().toLowerCase();
    if (startDate || endDate) return { from: startDate || undefined, to: endDate || undefined };
    const month = r.match(/^(?:month_)?(\d{4})[-_](\d{1,2})$/);
    if (month) {
        const first = new Date(Date.UTC(Number(month[1]), Number(month[2]) - 1, 1));
        return { from: iso(first), to: iso(addDays(addMonths(first, 1), -1)) };
    }
    const year = r.match(/^(?:year_)?(\d{4})$/);
    if (year) return { from: `${year[1]}-01-01`, to: `${year[1]}-12-31` };
    switch (r) {
        case "today": return { from: iso(dayStart), to: iso(dayStart) };
        case "yesterday": return { from: iso(addDays(dayStart, -1)), to: iso(addDays(dayStart, -1)) };
        case "7days": case "this_week": return { from: iso(addDays(dayStart, -7)) };
        case "30days": return { from: iso(addDays(dayStart, -30)) };
        case "this_month": return { from: iso(new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1))) };
        case "last_month": {
            const first = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth() - 1, 1));
            return { from: iso(first), to: iso(addDays(addMonths(first, 1), -1)) };
        }
        case "last3months": case "90days": return { from: iso(addMonths(dayStart, -3)) };
        case "last6months": return { from: iso(addMonths(dayStart, -6)) };
        case "this_year": return { from: `${dayStart.getUTCFullYear()}-01-01` };
        case "last_year": return { from: `${dayStart.getUTCFullYear() - 1}-01-01`, to: `${dayStart.getUTCFullYear() - 1}-12-31` };
        default: return {};
    }
}

function fail(res: Response, err: any, fallback: string) {
    if (err instanceof BillsError && (err.code === "BAD_REQUEST" || err.code === "NOT_FOUND")) {
        return res.status(err.code === "NOT_FOUND" ? 404 : 400).json({ message: err.message });
    }
    console.error("[zoho-bills]", fallback, err?.code || "", err?.message || err);
    return res.status(500).json({ message: fallback });
}

export async function registerZohoBillsRoutes(app: Express) {
    const deps = buildDeps();
    try {
        await ensureBillsSchema(deps);
        console.log("[zoho-bills] Bills tables verified/created");
    } catch (err: any) {
        console.warn("[zoho-bills] Could not verify/create Bills tables:", err?.message || err);
    }

    const guard = [authMiddleware, requireRole(...READ_ROLES)];
    const mapGuard = [authMiddleware, requireRole(...MAP_ROLES)];

    const runSync = (full: boolean, fromDate?: string, scope?: "linked" | "all") => {
        job.running = true;
        job.startedAt = new Date().toISOString();
        job.progress = { phase: "starting" };
        job.lastError = null;
        job.cancel = false;
        syncBills(deps, { full, fromDate, scope, onProgress: (p) => { job.progress = p; }, shouldCancel: () => job.cancel })
            .then((r) => { job.lastError = r.fatalError || null; })
            .catch((err) => {
                job.lastError = describeBillsError(err);
                console.error("[zoho-bills] sync crashed:", err?.code || "", err?.message || err);
            })
            .finally(() => { job.running = false; job.progress = null; job.cancel = false; });
    };

    app.post("/api/zoho-books/bills/sync", ...guard, async (req: Request, res: Response) => {
        if (!isZohoConfigured() || !ZOHO_BOOKS_ORGANIZATION_ID) {
            return res.status(503).json({ message: "Zoho Books is not fully configured. Please contact the administrator." });
        }
        if (job.running) return res.status(202).json({ started: false, running: true, startedAt: job.startedAt });
        // Optional window (default: last 6 months) and scope (default: only bills linked to BuildEstimate).
        let fromDate: string | undefined;
        if (req.body?.fromDate !== undefined && req.body?.fromDate !== null && req.body?.fromDate !== "") {
            const d = parseFromDate(req.body.fromDate);
            if (!d) return res.status(400).json({ message: "fromDate must be a valid past date (YYYY-MM-DD)." });
            fromDate = d;
        }
        const scope = req.body?.scope === "all" ? "all" : "linked";
        runSync(Boolean(req.body?.full), fromDate, scope);
        res.status(202).json({ started: true, running: true, startedAt: job.startedAt });
    });

    // Stop a running sync. Bills already saved stay; the next sync continues from where it left off.
    app.post("/api/zoho-books/bills/sync/cancel", ...guard, async (_req: Request, res: Response) => {
        if (!job.running) return res.json({ ok: true, running: false });
        job.cancel = true;
        job.progress = { ...(job.progress || {}), phase: "stopping" };
        res.json({ ok: true, running: true, stopping: true });
    });

    app.get("/api/zoho-books/bills/sync/status", ...guard, async (_req: Request, res: Response) => {
        try {
            res.json({
                configured: isZohoConfigured() && Boolean(ZOHO_BOOKS_ORGANIZATION_ID),
                running: job.running,
                startedAt: job.startedAt,
                progress: job.progress,
                lastError: job.lastError,
                stopping: job.cancel,
                lastSync: await getLastSync(deps),
                options: await getSyncOptions(deps),
            });
        } catch (err) {
            fail(res, err, "Failed to load sync status");
        }
    });

    // Housekeeping: drop stored bills that link to no BuildEstimate PO / project (our copy only; Zoho untouched).
    app.post("/api/zoho-books/bills/prune-unlinked", ...mapGuard, async (_req: Request, res: Response) => {
        if (job.running) return res.status(409).json({ message: "A sync is running. Try again when it finishes." });
        try { res.json({ ok: true, ...(await pruneUnlinkedBills(deps)) }); }
        catch (err) { fail(res, err, "Failed to remove unlinked bills"); }
    });

    // Optional background refresh, OFF unless ZOHO_BILLS_AUTO_SYNC_MINUTES is set.
    const autoMin = Number(process.env.ZOHO_BILLS_AUTO_SYNC_MINUTES || 0);
    if (autoMin > 0 && isZohoConfigured() && ZOHO_BOOKS_ORGANIZATION_ID) {
        setInterval(() => { if (!job.running) runSync(false); }, Math.max(autoMin, 5) * 60_000).unref?.();
    }

    app.get("/api/zoho-books/bills", ...guard, async (req: Request, res: Response) => {
        try {
            const q = req.query as Record<string, string>;
            res.json(await listBills(deps, {
                projectId: q.projectId, poId: q.poId, status: q.status, search: q.search,
                unassigned: q.unassigned === "1" || q.unassigned === "true",
                limit: Number(q.limit), offset: Number(q.offset),
            }));
        } catch (err) { fail(res, err, "Failed to load bills"); }
    });

    app.get("/api/zoho-books/bills/project-summary", ...guard, async (req: Request, res: Response) => {
        try {
            const q = req.query as Record<string, string>;
            res.json(await projectFinancials(deps, { projectId: q.projectId, ...resolveRange(q.dateRange, q.startDate, q.endDate) }));
        } catch (err) { fail(res, err, "Failed to load project billing summary"); }
    });

    app.get("/api/zoho-books/bills/po-summary", ...guard, async (req: Request, res: Response) => {
        try {
            const q = req.query as Record<string, string>;
            res.json({ pos: await poBilling(deps, { projectId: q.projectId, poId: q.poId }) });
        } catch (err) { fail(res, err, "Failed to load PO billing summary"); }
    });

    app.get("/api/zoho-books/bills/po/:poId/lines", ...guard, async (req: Request, res: Response) => {
        try { res.json(await poLineBilling(deps, String(req.params.poId))); }
        catch (err) { fail(res, err, "Failed to load PO line billing"); }
    });

    app.get("/api/zoho-books/bills/mapping", ...guard, async (_req: Request, res: Response) => {
        try { res.json(await mappingOverview(deps)); }
        catch (err) { fail(res, err, "Failed to load project mapping"); }
    });

    app.post("/api/zoho-books/bills/mapping", ...mapGuard, async (req: Request, res: Response) => {
        try {
            const b = req.body || {};
            const updated = await setMapping(deps, {
                type: b.type, refId: String(b.refId || ""), projectId: String(b.projectId || ""),
                label: b.label ? String(b.label) : undefined, userId: req.user?.username || req.user?.id,
            });
            res.json({ ok: true, billsRecalculated: updated });
        } catch (err) { fail(res, err, "Failed to save mapping"); }
    });

    app.delete("/api/zoho-books/bills/mapping", ...mapGuard, async (req: Request, res: Response) => {
        try {
            const b = req.body && Object.keys(req.body).length ? req.body : req.query;
            const type = String(b.type || "");
            if (type !== "zoho_project" && type !== "bill") return res.status(400).json({ message: "Invalid mapping type" });
            res.json({ ok: true, billsRecalculated: await removeMapping(deps, type, String(b.refId || "")) });
        } catch (err) { fail(res, err, "Failed to remove mapping"); }
    });

    // Keep this LAST among /bills/* so the fixed paths above win over ":id".
    app.get("/api/zoho-books/bills/:id", ...guard, async (req: Request, res: Response) => {
        try {
            const bill = await getBillDetail(deps, String(req.params.id));
            if (!bill) return res.status(404).json({ message: "Bill not found" });
            res.json(bill);
        } catch (err) { fail(res, err, "Failed to load bill"); }
    });

    // Reports: project-wise expenditure from actual bills (additive; existing reports untouched).
    app.get(
        "/api/reports/financial/project-bills",
        authMiddleware,
        requireRole("admin", "software_team"),
        async (req: Request, res: Response) => {
            try {
                const q = req.query as Record<string, string>;
                const out = await projectFinancials(deps, { projectId: q.projectId, ...resolveRange(q.dateRange, q.startDate, q.endDate) });
                let records = out.records;
                if (q.search) {
                    const s = q.search.toLowerCase();
                    records = records.filter((r) => `${r.project_name} ${r.client_name || ""}`.toLowerCase().includes(s));
                }
                res.json({ records, totals: out.totals, lastSync: await getLastSync(deps) });
            } catch (err) { fail(res, err, "Failed to generate project bills report"); }
        }
    );
}