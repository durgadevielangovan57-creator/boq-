import { ceilQty } from "../shared/ceilQty";
import type { Express, Request, Response } from "express";
import {
  registerVendorOnboardingRoutes, normalizeEmail, findUserByEmail, findShopByVendorEmail,
  vendorEmailProblem, linkVendorToShop, setShopVendorEmail, approveShopsOfVendor,
  settleVendorForShop, newShopProblem, findDuplicateShop, insertVendorShop,
  canSeeVendorEmail, shopForViewer, mustChangePassword, markPasswordChanged,
} from "./vendor_onboarding";
import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import multer from "multer";
import sharp from "sharp";
import ws from "ws";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
const supabaseStorage = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey, {
  realtime: {
    transport: ws as any
  }
}) : null;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { comparePasswords, generateToken, hashPassword } from "./auth";
import { authMiddleware, requireRole, requireRoleOrPermission } from "./middleware";
import { randomUUID } from "crypto";
import { query } from "./db/client";
import { sendSketchPlanEmail, sendSiteReportEmail, sendProposalStatusEmail, sendMaterialRateChangeEmail, sendCommentMentionEmail, sendPasswordUpdatedEmail, sendMaterialSubmissionRejectedEmail, sendVersionSubmittedEmail, sendVersionApprovedEmail } from "./email";
import { logActivity } from "./audit";
import { registerSketchRoutes } from "./sketch_routes";
import { registerVoiceAssistantRoutes } from "./voice_assistant_routes";
import boqAiRouter from "./rag/chat";
import { registerPoMergeRoutes } from "./po_merge_routes";
import { registerManualPoRoutes } from "./manual_po_routes";
import { registerPoNotificationRoutes, notifyDirectPoSubmitted } from "./po_notification_routes";
import { registerPoBudgetTrackerRoutes, poActivityMiddleware } from "./po_budget_tracker";
import { registerPoBalanceRoutes } from "./po_balance";
import { registerPoChangeHistoryRoutes, ensurePoChangeHistoryTable, pairChanges, recordPoChanges } from "./po_change_history";
import { registerMaterialPriceHistoryRoutes } from "./material_price_history";
import { registerMaterialSamePriceRoutes } from "./material_same_price_requests";
import { registerMaterialEditRequestRoutes } from "./material_edit_requests";
import { registerPoMaterialChangeRequestRoutes, submitPoMaterialChangeRequests } from "./po_material_change_requests";
import { registerQuoteMaterialApprovalRoutes } from "./quote_material_approval_routes";
import { registerVendorQuoteRoutes } from "./vendor_quote_routes";
import { registerVendorRateRequestRoutes } from "./vendor_rate_requests";
import { registerZohoBooksRoutes } from "./zoho_routes";
import { registerZohoInvoiceRoutes } from "./zoho_invoice_routes";
import { registerProjectDocumentsRoutes } from "./project_documents_routes";
import { registerBomMaterialMappingRoutes } from "./bom_material_mapping_routes";
import { registerAdminBomClassificationRoutes } from "./admin_bom_classification_routes";
import { registerRichTextRoutes } from "./rich_text_routes";
import { registerAccessRolesRoutes } from "./access_roles_routes";
import { accessGate } from "./access_gate";
import { registerCompanyRoutes } from "./company_routes";
import { registerOrgBridge } from "./org_bridge";
import { registerOrgRoutes } from "./org_routes";
import {
  guardManualPoStatusChange,
  guardManualPoDecision,
  guardManualPoRevise,
  guardManualPoRateChange,
} from "./manual_po_workflow";
import { convertSketchToBoqItems } from "./lib/sketch_converter";
import { WebSocketServer } from 'ws';
import bomSketchSync from "./lib/bom_sketch_sync";


export async function registerRoutes(
  httpServer: Server,
  app: Express,
): Promise<Server> {
  const { archiveService } = await import("./archive_service");

  // Custom-role enforcement. Must be first so it runs before every route.
  // No effect for users without a custom role, nor for admin / software_team.
  app.use("/api", accessGate);

  // Company registration and subscription (legacy stage 1; only loaded when explicitly enabled)
  if (process.env.SUBSCRIPTIONS_ENABLED === "true") {
    await registerOrgBridge(app); // company (org) users: must be mounted before the BOQ routes
    await registerOrgRoutes(app); // company register / login / team / plan / Zoho connect
    await registerCompanyRoutes(app);
  }

  // Voice translation endpoint
  app.post('/api/translate-voice', async (req: Request, res: Response) => {
    try {
      const { text } = req.body;
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY || ''}`
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: 'You are an assistant that corrects grammar and translates speech to English. Your output should only be the finalized English text without any additional commentary. If the text is in Tamil, translate it to professional English. If it is in English, correct the grammar.' },
            { role: 'user', content: text }
          ]
        })
      });
      if (!response.ok) {
        throw new Error('Failed to translate');
      }
      const data = await response.json();
      res.json({ translatedText: data.choices[0].message.content.trim() });
    } catch (err) {
      console.error('Translation error:', err);
      res.status(500).json({ error: 'Translation failed' });
    }
  });

  // PO Budget & Activity tracker (additive, observe-only; must be mounted before the PO routes)
  app.use(poActivityMiddleware);

  // Sketch Plan Routes
  await registerSketchRoutes(app);

  // Sketch a Plan AI voice assistant (isolated, additive; intent recognition only)
  registerVoiceAssistantRoutes(app);

  // BOQ AI assistant (chat, BOM with vendor rates, voice)
  app.use("/api/boq-ai", boqAiRouter);

  // PO merge-selected-items routes (additive)
  await registerPoMergeRoutes(app);

  // Direct "Create Purchase Order" routes + Zoho Books PO sync (additive modules)
  await registerManualPoRoutes(app);
  // PO notifications (in-app feed + e-mail to Admin/Presales) — previously defined but never registered
  await registerPoNotificationRoutes(app);
  await registerPoChangeHistoryRoutes(app);
  await registerPoBudgetTrackerRoutes(app);
  registerPoBalanceRoutes(app);
  await registerMaterialPriceHistoryRoutes(app);
  // Same-price confirmation requests (isolated, additive; intercepts approve/reject ONLY for source=same_price rows)
  await registerMaterialSamePriceRoutes(app);
  // Material edits by non-admins wait for admin approval (isolated, additive; intercepts approve/reject ONLY for source=material_edit rows)
  await registerMaterialEditRequestRoutes(app);
  await registerPoMaterialChangeRequestRoutes(app);
  // Quote -> Materials Rate & New Material Approval (isolated, additive; reuses material_submissions)
  await registerQuoteMaterialApprovalRoutes(app);
  // Vendor-created quotes -> Quote Approvals (isolated, additive; own tables)
  await registerVendorQuoteRoutes(app);
  // Vendor-wise rate update via shareable link (isolated, additive; proposals only, rates change only on internal approval)
  await registerVendorRateRequestRoutes(app);
  await registerZohoBooksRoutes(app);
  // Zoho Books Invoices (isolated, additive; no new tables)
  await registerZohoInvoiceRoutes(app);

  // Project documents (quotes etc.) — isolated, additive module
  registerProjectDocumentsRoutes(app);

  // Bulk material → shop mapping (isolated, additive; reuses material_submissions, no new tables)
  await registerBomMaterialMappingRoutes(app);
  // Admin-only: change category/subcategory of BOM products & materials (isolated, additive)
  await registerAdminBomClassificationRoutes(app);
  await registerRichTextRoutes(app);
  await registerAccessRolesRoutes(app);

  // Upload Route for Supabase Storage
  app.post("/api/upload", authMiddleware, upload.single("file"), async (req: Request, res: Response): Promise<any> => {
    try {
      if (!supabaseStorage) {
        return res.status(500).json({ message: "Supabase storage is not configured." });
      }
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded." });
      }

      const file = req.file;
      let fileExt = file.originalname.split(".").pop();
      let fileBuffer = file.buffer;
      let mimeType = file.mimetype;

      if (mimeType.startsWith('image/') && !mimeType.includes('svg')) {
        try {
          // Compress large images to WebP
          fileBuffer = await sharp(file.buffer)
            .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer();
          fileExt = 'webp';
          mimeType = 'image/webp';
        } catch (err) {
          console.error("Failed to compress image, falling back to original:", err);
        }
      }

      const fileName = `${randomUUID()}.${fileExt}`;
      const filePath = `${fileName}`;

      const { data, error } = await supabaseStorage.storage
        .from("boq-images")
        .upload(filePath, fileBuffer, {
          contentType: mimeType,
          upsert: true,
        });

      if (error) {
        throw error;
      }

      const { data: publicUrlData } = supabaseStorage.storage
        .from("boq-images")
        .getPublicUrl(filePath);

      res.json({ url: publicUrlData.publicUrl, name: file.originalname });
    } catch (err: any) {
      console.error("/api/upload error:", err);
      res.status(500).json({ message: "Upload failed", error: err.message });
    }
  });

  // ==================== REAL-TIME PRESENCE ====================
  const wss = new WebSocketServer({ noServer: true });
  const planPresences = new Map<string, Set<string>>();

  // Attach to existing httpServer
  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url!, `http://${request.headers.host}`).pathname;
    if (pathname === '/ws-presence') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  wss.on('connection', (ws) => {
    let currentPlanId: string | null = null;
    let currentUser: string | null = null;

    ws.on('message', (message) => {
      try {
        const data = JSON.parse(message.toString());
        if (data.type === 'join') {
          currentPlanId = data.planId;
          currentUser = data.user;
          if (currentPlanId && currentUser) {
            if (!planPresences.has(currentPlanId)) {
              planPresences.set(currentPlanId, new Set());
            }
            planPresences.get(currentPlanId)!.add(currentUser);
            broadcastPresence(currentPlanId);
          }
        }
      } catch (e) {
        console.error('WS Presence error:', e);
      }
    });

    ws.on('close', () => {
      if (currentPlanId && currentUser) {
        planPresences.get(currentPlanId)?.delete(currentUser);
        broadcastPresence(currentPlanId);
      }
    });

    function broadcastPresence(planId: string) {
      const users = Array.from(planPresences.get(planId) || []);
      const msg = JSON.stringify({ type: 'presence', planId, users });
      wss.clients.forEach((client) => {
        if (client.readyState === 1) {
          client.send(msg);
        }
      });
    }
  });
  // ==================== END PRESENCE ====================

  // Ensure Column Exists with DEFAULT false, and sync current state to prevent sorting bugs (NULLS vs FALSE)
  await query("UPDATE boq_versions SET is_last_final = FALSE WHERE is_last_final IS NULL");

  // Performance indexes for BOM/BOQ
  await query("CREATE INDEX IF NOT EXISTS idx_boq_items_version_id ON boq_items (version_id)");
  await query("CREATE INDEX IF NOT EXISTS idx_boq_versions_project_id ON boq_versions (project_id)");
  await query("CREATE INDEX IF NOT EXISTS idx_boq_projects_status ON boq_projects (project_status)");

  // ==================== AUDIT / SPY ROUTES ====================

  // GET /api/audit/logs - Fetch activity logs for the Spy Dashboard
  app.get("/api/audit/logs", authMiddleware, requireRole("admin", "software_team"), async (req: Request, res: Response) => {
    try {
      const { username, module, action, limit = "200" } = req.query;
      let sql = `SELECT id::text, user_id, username, user_role as role, action, module, description as details, metadata, ip_address, 
                        user_agent, page, requested_at as created_at
                 FROM audit_logs WHERE 1=1`;
      const params: any[] = [];

      if (username) {
        params.push(`%${username}%`);
        sql += ` AND username ILIKE $${params.length}`;
      }
      if (module && module !== "all") {
        params.push(module);
        sql += ` AND module = $${params.length}`;
      }
      if (action && action !== "all") {
        params.push(action);
        sql += ` AND action = $${params.length}`;
      }

      params.push(Math.min(Number(limit) || 200, 1000));
      sql += ` ORDER BY requested_at DESC LIMIT $${params.length}`;

      const result = await query(sql, params);
      res.json({ logs: result.rows });
    } catch (err) {
      console.error("/api/audit/logs GET error", err);
      res.status(500).json({ message: "Failed to fetch audit logs" });
    }
  });

  // GET /api/audit/usage-analytics - Fetch usage analytics
  app.get("/api/audit/usage-analytics", authMiddleware, requireRole("admin", "software_team"), async (req: Request, res: Response) => {
    try {
      const { fromDate, toDate } = req.query;

      let dateFilter = "";
      const params: any[] = [];

      if (fromDate) {
        params.push(fromDate);
        dateFilter += ` AND requested_at >= $${params.length}::timestamp`;
      }

      if (toDate) {
        params.push(toDate);
        // Add 1 day to toDate to include the entire day if it's just a date string
        dateFilter += ` AND requested_at < ($${params.length}::date + interval '1 day')`;
      }

      const userStatsSql = `
        WITH daily_stats AS (
          SELECT 
            username,
            user_role as role,
            DATE(requested_at) as log_date,
            MIN(requested_at) as first_active,
            MAX(requested_at) as last_active,
            COUNT(CASE WHEN module = 'AUTH' AND action = 'CREATE' AND details ILIKE '%login%' THEN 1 END) as login_count,
            COUNT(*) as total_actions,
            -- Estimate egress based on actions, assuming ~5KB per action on average
            COUNT(*) * 5.0 / 1024.0 as est_egress_mb
          FROM audit_logs
          WHERE username IS NOT NULL ${dateFilter}
          GROUP BY username, user_role, DATE(requested_at)
        )
        SELECT 
          username,
          MAX(role) as role,
          SUM(EXTRACT(EPOCH FROM (last_active - first_active))/3600.0) as total_active_hours,
          SUM(login_count) as total_logins,
          MAX(last_active) as last_active_time,
          AVG(EXTRACT(EPOCH FROM (last_active - first_active))/3600.0) as avg_daily_hours,
          SUM(est_egress_mb) as total_egress_mb,
          SUM(total_actions) as total_actions
        FROM daily_stats
        GROUP BY username
        ORDER BY total_active_hours DESC
      `;

      const result = await query(userStatsSql, params);

      // Calculate overall system stats
      const totalEgress = result.rows.reduce((sum, row) => sum + Number(row.total_egress_mb || 0), 0);
      const totalActions = result.rows.reduce((sum, row) => sum + Number(row.total_actions || 0), 0);

      res.json({
        userStats: result.rows,
        systemStats: {
          totalEgressMb: totalEgress,
          totalActions,
        }
      });

    } catch (err) {
      console.error("/api/audit/usage-analytics GET error", err);
      res.status(500).json({ message: "Failed to fetch usage analytics" });
    }
  });

  // GET /api/audit/usage-analytics/:username - Fetch detailed usage analytics for a specific user
  app.get("/api/audit/usage-analytics/:username", authMiddleware, requireRole("admin", "software_team"), async (req: Request, res: Response) => {
    try {
      const { username } = req.params;
      const { fromDate, toDate } = req.query;

      let dateFilter = "AND username = $1";
      const params: any[] = [username];

      if (fromDate) {
        params.push(fromDate);
        dateFilter += ` AND requested_at >= $${params.length}::timestamp`;
      }

      if (toDate) {
        params.push(toDate);
        dateFilter += ` AND requested_at < ($${params.length}::date + interval '1 day')`;
      }

      const moduleStatsSql = `
        WITH user_logs AS (
          SELECT 
            module,
            requested_at,
            LAG(requested_at) OVER (ORDER BY requested_at) as prev_time
          FROM audit_logs
          WHERE 1=1 ${dateFilter}
        ),
        time_diffs AS (
          SELECT
            module,
            CASE 
              WHEN prev_time IS NULL THEN 5 -- Base 5 minutes for first action
              WHEN EXTRACT(EPOCH FROM (requested_at - prev_time)) > 1800 THEN 5 -- If idle > 30m, count as 5m
              ELSE EXTRACT(EPOCH FROM (requested_at - prev_time)) / 60.0
            END as minutes_spent
          FROM user_logs
        )
        SELECT 
          module,
          COALESCE(SUM(minutes_spent), 0) as total_minutes,
          COUNT(*) as action_count
        FROM time_diffs
        GROUP BY module
        ORDER BY total_minutes DESC
      `;

      const result = await query(moduleStatsSql, params);

      res.json({ moduleStats: result.rows });
    } catch (err) {
      console.error("/api/audit/usage-analytics/:username GET error", err);
      res.status(500).json({ message: "Failed to fetch detailed user analytics" });
    }
  });

  // POST /api/audit/navigate - Record page navigation from the frontend NavigationLogger
  app.post("/api/audit/navigate", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { page, module, details } = req.body;
      await logActivity({
        userId: user?.id,
        username: user?.username,
        role: user?.role,
        action: "NAVIGATE",
        module: module || (page || "").split("/")[1]?.toUpperCase() || "HOME",
        page,
        details: details || `Navigated to ${page}`,
        ipAddress: req.ip,
        userAgent: req.get("user-agent"),
      });
      res.json({ success: true });
    } catch (err) {
      console.error("/api/audit/navigate POST error", err);
      res.status(500).json({ message: "Failed to log navigation" });
    }
  });

  // GET /api/audit/online-users - Who is currently online & which page/module they're on (Current Activity tab)
  app.get("/api/audit/online-users", authMiddleware, requireRole("admin", "software_team"), async (req: Request, res: Response) => {
    try {
      // "Online" = most recent logged action (navigation or write action) within the last 5 minutes
      const sql = `
        SELECT DISTINCT ON (username)
          user_id, username, user_role as role, action, module, page,
          requested_at as last_active
        FROM audit_logs
        WHERE username IS NOT NULL
          AND requested_at > NOW() - INTERVAL '5 minutes'
        ORDER BY username, requested_at DESC
      `;
      const result = await query(sql);
      // Most recently active first
      const rows = result.rows.sort(
        (a: any, b: any) => new Date(b.last_active).getTime() - new Date(a.last_active).getTime()
      );
      res.json({ users: rows });
    } catch (err) {
      console.error("/api/audit/online-users GET error", err);
      res.status(500).json({ message: "Failed to fetch online users" });
    }
  });

  // ==================== END AUDIT ROUTES ====================


  // --- ARCHIVE & TRASH API ENDPOINTS ---
  app.get('/api/archive', authMiddleware, async (req, res) => {
    res.json({ items: await archiveService.getArchived() });
  });

  app.get('/api/trash', authMiddleware, async (req, res) => {
    res.json({ items: await archiveService.getTrashed() });
  });

  app.post('/api/archive/:id/trash', authMiddleware, async (req, res) => {
    const item = await archiveService.trashArchiveItem(req.params.id);
    if (item) res.json({ success: true, item });
    else res.status(404).json({ error: "Item not found in archive" });
  });

  app.post('/api/archive/:id/restore', authMiddleware, async (req, res) => {
    const success = await archiveService.restoreArchiveItem(req.params.id);
    if (success) res.json({ success: true });
    else res.status(404).json({ error: "Item not found in archive or trash" });
  });

  app.delete('/api/archive/:id/permanent', authMiddleware, async (req, res) => {
    try {
      const item = await archiveService.permanentlyDelete(req.params.id);
      if (!item) return res.status(404).json({ error: "Item not found" });

      // Actually delete from DB now based on module
      if (item.module === 'materials') {
        await query("DELETE FROM materials WHERE id = $1", [item.originId]);
      } else if (item.module === 'products') {
        await query("DELETE FROM products WHERE id = $1", [item.originId]);
      } else if (item.module === 'boq_items') {
        await query("DELETE FROM boq_items WHERE id = $1", [item.originId]);
      } else if (item.module === 'boq_projects') {
        await query("DELETE FROM boq_projects WHERE id = $1", [item.originId]);
        // Also cleanup dependent items/versions if needed, but usually cascading or manual delete handles it
        await query("DELETE FROM boq_versions WHERE project_id = $1", [item.originId]);
        await query("DELETE FROM boq_items WHERE project_id = $1", [item.originId]);
      } else if (item.module === 'templates') {
        await query("DELETE FROM material_templates WHERE id = $1", [item.originId]);
      } else if (item.module === 'categories') {
        await query("DELETE FROM vendor_categories WHERE id = $1", [item.originId]);
      } else if (item.module === 'subcategories') {
        await query("DELETE FROM vendor_subcategories WHERE id = $1", [item.originId]);
      } else if (item.module === 'sketch_plans') {
        await query("DELETE FROM sketch_plans WHERE id = $1", [item.originId]);
      } // add others as needed

      res.json({ success: true, message: "Permanently deleted" });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Failed to permanently delete" });
    }
  });
  // --- END ARCHIVE ENDPOINTS ---
  // Helper to parse numeric values safely from strings (e.g. "₹ 1,500.00")
  const parseSafeNumeric = (val: any): number | null => {
    if (val === undefined || val === null || val === "") return null;
    if (typeof val === "number") return isNaN(val) ? null : val;

    try {
      // Remove currency symbols, commas, and other non-numeric chars except decimals
      const cleaned = String(val).replace(/[^0-9.-]/g, "");
      const parsed = parseFloat(cleaned);
      return isNaN(parsed) ? null : parsed;
    } catch {
      return null;
    }
  };

  // Quantity-Based Project Pricing — validates an optional min/max quantity
  // range before it is saved with a Project Pricing rule. Both values are
  // optional; validation only runs on whatever is actually provided so
  // materials/submissions that don't use this feature are unaffected.
  // Returns an error message string, or null if the range is valid.
  const validateQuantityRange = (
    minRaw: any,
    maxRaw: any,
  ): string | null => {
    const hasMin = minRaw !== undefined && minRaw !== null && minRaw !== "";
    const hasMax = maxRaw !== undefined && maxRaw !== null && maxRaw !== "";
    if (!hasMin && !hasMax) return null;

    if (hasMin) {
      const min = parseSafeNumeric(minRaw);
      if (min === null) return "Min Quantity must be a valid number";
      if (min < 0) return "Min Quantity cannot be negative";
    }
    if (hasMax) {
      const max = parseSafeNumeric(maxRaw);
      if (max === null) return "Max Quantity must be a valid number";
      if (max < 0) return "Max Quantity cannot be negative";
    }
    if (hasMin && hasMax) {
      const min = parseSafeNumeric(minRaw);
      const max = parseSafeNumeric(maxRaw);
      if (min !== null && max !== null && min > max) {
        return "Min Quantity cannot be greater than Max Quantity";
      }
    }
    return null;
  };

  // Seed default material templates on startup (best-effort)
  try {
    // dynamic import to avoid circular deps during startup
    const { seedMaterialTemplates } = await import("./seed-templates");
    await seedMaterialTemplates();
  } catch (err: unknown) {
    console.warn(
      "[seed] Could not run material template seed:",
      (err as any)?.message || err,
    );
  }

  // Seed category and subcategory tables on startup
  try {
    const { seedMaterialCategories } = await import("./seed-categories");
    await seedMaterialCategories();
  } catch (err: unknown) {
    console.warn(
      "[seed] Could not run category seed:",
      (err as any)?.message || err,
    );
  }

  // One-time repair: link orphaned materials (template_id IS NULL) to matching templates
  try {
    const repairResult = await query(
      `UPDATE materials m
       SET template_id = t.id
       FROM material_templates t
       WHERE m.template_id IS NULL
         AND (LOWER(m.name) = LOWER(t.name) OR m.code = t.code)`
    );
    if (repairResult.rowCount && repairResult.rowCount > 0) {
      console.log(`[repair] Linked ${repairResult.rowCount} orphaned materials to their templates`);
    }
  } catch (err: unknown) {
    console.warn("[repair] Could not link orphaned materials:", (err as any)?.message || err);
  }

  // Ensure email_groups table has is_client_group column (migration for older schemas)
  try {
    console.log("[migration] email_groups.is_client_group column ensured");
  } catch (err: unknown) {
    console.warn("[migration] Could not add is_client_group column to email_groups:", (err as any)?.message || err);
  }

  // Ensure messages table exists (create if missing) to avoid runtime errors in dev
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        sender_name TEXT NOT NULL,
        sender_email TEXT,
        sender_role TEXT,
        message TEXT NOT NULL,
        info TEXT,
        admin_reply TEXT,
        is_read BOOLEAN DEFAULT FALSE,
        sent_at TIMESTAMPTZ DEFAULT now(),
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(
      `CREATE INDEX IF NOT EXISTS idx_messages_sender_role ON messages (sender_role)`,
    );
    await query(
      `CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages (created_at)`,
    );

    // Create bom_comments table
    await query(`
      CREATE TABLE IF NOT EXISTS bom_comments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        version_id VARCHAR(100) NOT NULL,
        product_id TEXT,
        item_id TEXT,
        user_id TEXT NOT NULL,
        user_full_name TEXT NOT NULL,
        comment_text TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        visible_to TEXT[],
        read_by TEXT[] DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    // Migration for existing tables that might have been created with UUID or missing columns
    await query(`ALTER TABLE bom_comments ALTER COLUMN version_id TYPE VARCHAR(100)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_bom_comments_version_id ON bom_comments (version_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_bom_comments_itemId ON bom_comments (item_id)`);

    // Added missing /api/users route for tagging feature
    app.get("/api/users", authMiddleware, async (req: Request, res: Response) => {
      try {
        const result = await query(`SELECT id, username, role, full_name as "fullName", department FROM users ORDER BY full_name ASC`);
        res.json({ users: result.rows });
      } catch (err) {
        console.error("GET /api/users error", err);
        res.status(500).json({ message: "Failed to fetch users" });
      }
    });

  } catch (err: unknown) {
    console.warn(
      "[migrations] ensure messages/comments tables failed (continuing):",
      (err as any)?.message || err,
    );
  }

  // Ensure alerts table exists (stores system alerts e.g. material rate edits)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS alerts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type TEXT NOT NULL,
        material_id VARCHAR(100),
        name TEXT,
        old_rate NUMERIC,
        new_rate NUMERIC,
        edited_by TEXT,
        shop_id VARCHAR(100),
        shop_name TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts (created_at)`);

    // Ensure sketch_plan_locks table exists
    await query(`
      CREATE TABLE IF NOT EXISTS sketch_plan_locks (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES sketch_plans(id) ON DELETE CASCADE,
        is_locked BOOLEAN DEFAULT FALSE,
        request_status TEXT DEFAULT 'none', -- 'none', 'pending', 'approved', 'rejected'
        request_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(plan_id)
      )
    `);
    try {
      await query(`ALTER TABLE sketch_plan_locks ADD CONSTRAINT sketch_plan_locks_plan_id_key UNIQUE (plan_id)`);
    } catch (err) {
      // Ignore if constraint already exists
    }
    console.log("[migrations] sketch_plan_locks table ensured");

    // Ensure boq_versions columns exist for BOM vs BOQ distinction and finalization

    // Fix unique constraint to include type
    try {
      await query(`ALTER TABLE boq_versions DROP CONSTRAINT IF EXISTS boq_versions_project_id_version_number_key CASCADE`);
      await query(`ALTER TABLE boq_versions ADD CONSTRAINT boq_versions_project_id_type_version_number_key UNIQUE(project_id, type, version_number)`);
    } catch (e: any) {
      // 42P07 = duplicate_object: constraint already exists, safe to ignore
      if (e?.code !== '42P07') {
        console.warn("[migrations] Could not update unique constraint for boq_versions:", e?.message || e);
      }
    }
    console.log("[migrations] boq_versions 'type', 'is_locked', 'last_template_snapshot', 'is_last_final', and 'category_order' ensured");

    // Ensure image column exists on products
    console.log("[migrations] products 'image' column ensured");
    console.log("[migrations] products 'category' column ensured");
  } catch (err: unknown) {
    console.warn('[migrations] ensure alerts table failed (continuing):', (err as any)?.message || err);
  }
  // Ensure alerts table has shop columns (for upgrades)
  try {
  } catch (err: unknown) {
    console.warn('[migrations] ensure alerts shop columns failed (continuing):', (err as any)?.message || err);
  }

  // Alerts API endpoints (persisted in DB)
  // GET /api/alerts
  app.get('/api/alerts', async (_req, res) => {
    try {
      const result = await query(`SELECT id::text, type, material_id, name, old_rate, new_rate, edited_by, shop_id, shop_name, created_at FROM alerts ORDER BY created_at DESC LIMIT 200`);
      res.json({ alerts: result.rows });
    } catch (err) {
      console.error('/api/alerts GET error', err);
      res.status(500).json({ message: 'failed to load alerts' });
    }
  });

  // POST /api/alerts - create alert
  app.post('/api/alerts', authMiddleware, requireRole('admin', 'software_team', 'purchase_team'), async (req: Request, res: Response) => {
    try {
      const { type, materialId, name, oldRate, newRate, editedBy, shopId, shopName } = req.body || {};
      const id = randomUUID();
      const result = await query(`INSERT INTO alerts (id, type, material_id, name, old_rate, new_rate, edited_by, shop_id, shop_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) RETURNING id::text, type, material_id, name, old_rate, new_rate, edited_by, shop_id, shop_name, created_at`, [id, type, materialId || null, name || null, oldRate || null, newRate || null, editedBy || null, shopId || null, shopName || null]);
      res.status(201).json({ alert: result.rows[0] });
    } catch (err) {
      console.error('/api/alerts POST error', err);
      res.status(500).json({ message: 'failed to create alert' });
    }
  });

  // DELETE /api/alerts - clear all
  app.delete('/api/alerts', authMiddleware, requireRole('admin', 'software_team'), async (_req, res) => {
    try {
      await query(`DELETE FROM alerts`);
      res.json({ message: 'alerts cleared' });
    } catch (err) {
      console.error('/api/alerts DELETE error', err);
      res.status(500).json({ message: 'failed to clear alerts' });
    }
  });

  // DELETE /api/alerts/:id - dismiss single alert
  app.delete('/api/alerts/:id', authMiddleware, requireRole('admin', 'software_team'), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      await query(`DELETE FROM alerts WHERE id = $1`, [id]);
      res.json({ message: 'alert dismissed' });
    } catch (err) {
      console.error('/api/alerts/:id DELETE error', err);
      res.status(500).json({ message: 'failed to delete alert' });
    }
  });

  // ==================== SUPPORT MESSAGES ROUTES ====================

  // GET /api/support-messages - Fetch messages (filtered by user if not admin)
  app.get("/api/support-messages", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      let sql = `SELECT id::text, sender_name, sender_email, sender_role, message, info, admin_reply, is_read, sent_at as submitted_at, created_at 
                 FROM messages`;
      const params: any[] = [];

      // If not admin/software/purchase, only show their own messages
      if (user.role !== 'admin' && user.role !== 'software_team' && user.role !== 'purchase_team') {
        params.push(user.username);
        sql += ` WHERE sender_email = $${params.length}`;
      }

      sql += ` ORDER BY created_at DESC`;

      const result = await query(sql, params);
      res.json({ messages: result.rows });
    } catch (err) {
      console.error("/api/support-messages GET error", err);
      res.status(500).json({ message: "Failed to fetch support messages" });
    }
  });

  // POST /api/support-messages - Create new message
  app.post("/api/support-messages", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { senderName, message, info, admin_reply } = req.body;

      if (!message) {
        return res.status(400).json({ message: "Message content is required" });
      }

      const id = randomUUID();
      const result = await query(
        `INSERT INTO messages (id, sender_name, sender_email, sender_role, message, info, admin_reply) 
         VALUES ($1, $2, $3, $4, $5, $6, $7) 
         RETURNING id::text, sender_name, sender_email, sender_role, message, info, admin_reply, is_read, sent_at as submitted_at, created_at`,
        [id, senderName || user.fullName || user.username, user.username, user.role, message, info || null, admin_reply || null]
      );

      res.status(201).json({ message: result.rows[0] });
    } catch (err) {
      console.error("/api/support-messages POST error", err);
      res.status(500).json({ message: "Failed to send message" });
    }
  });

  // PUT /api/support-messages/:id - Update message (replies or status)
  app.put("/api/support-messages/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { admin_reply, is_read, info } = req.body;

      const result = await query(
        `UPDATE messages 
         SET admin_reply = COALESCE($1, admin_reply),
             is_read = COALESCE($2, is_read),
             info = COALESCE($3, info)
         WHERE id = $4
         RETURNING id::text, sender_name, sender_email, sender_role, message, info, admin_reply, is_read, sent_at as submitted_at, created_at`,
        [admin_reply || null, is_read !== undefined ? is_read : null, info || null, id]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ message: "Message not found" });
      }

      res.json({ message: result.rows[0] });
    } catch (err) {
      console.error("/api/support-messages PUT error", err);
      res.status(500).json({ message: "Failed to update message" });
    }
  });

  // DELETE /api/support-messages/:id - Delete message
  app.delete("/api/support-messages/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const user = (req as any).user;

      // Only allow user to delete their own, or admin to delete any
      const checkResult = await query("SELECT sender_email FROM messages WHERE id = $1", [id]);
      if (checkResult.rowCount === 0) {
        return res.status(404).json({ message: "Message not found" });
      }

      if (user.role !== 'admin' && user.username !== checkResult.rows[0].sender_email) {
        return res.status(403).json({ message: "Unauthorized to delete this message" });
      }

      await query("DELETE FROM messages WHERE id = $1", [id]);
      res.json({ success: true });
    } catch (err) {
      console.error("/api/support-messages DELETE error", err);
      res.status(500).json({ message: "Failed to delete message" });
    }
  });

  // Legacy accumulated_products and estimator_step9/11/12 tables removed per request

  // Ensure material_submissions table has required columns
  try {
    // "Generate BOM: Change Shop & Rate" — lets a user request a different
    // shop + rate for a material already used on a BOQ line. These rows piggy-back
    // on the existing material_submissions table (so they show up on the same
    // Materials Approval screen as other material requests) but describe a
    // change to an *already-approved* material rather than a brand-new one,
    // so template_id is not applicable and must be nullable.
    const materialSubmissionCols = [
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS source VARCHAR(50) DEFAULT 'new_material'",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS previous_material_id VARCHAR(100)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS material_name VARCHAR(255)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS previous_shop_name VARCHAR(255)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS previous_rate DECIMAL(15,2)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS requested_shop_name VARCHAR(255)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS boq_item_id VARCHAR(100)",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS boq_version_id VARCHAR(100)",
      "ALTER TABLE material_submissions ALTER COLUMN template_id DROP NOT NULL",
      // Quantity-Based Project Pricing (additive, optional) — lets a Project
      // Pricing submission carry an optional min/max quantity range along
      // with its rate. NULL/absent on every existing row, so nothing about
      // existing submissions or their approval changes.
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS min_quantity NUMERIC",
      "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS max_quantity NUMERIC",
    ];
    for (const sql of materialSubmissionCols) {
      try { await query(sql); } catch { /* column may already exist / already nullable */ }
    }
    console.log("[db] material_submissions columns ensured (Change Shop & Rate support)");

    // Ensure materials table has the optional Quantity-Based Project Pricing
    // columns. Purely additive: existing materials keep NULL for both and
    // continue to behave exactly as before (see feature doc — "Quantity-
    // Based Project Pricing"). Only materials where an admin explicitly sets
    // both/either value get the new range-eligibility behavior in the BOM.
    try {
      const materialsCols = [
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS min_quantity NUMERIC",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS max_quantity NUMERIC",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS disabled BOOLEAN DEFAULT FALSE",
      ];
      for (const sql of materialsCols) {
        try { await query(sql); } catch { /* column may already exist */ }
      }
      console.log("[db] materials columns ensured (Quantity-Based Project Pricing support)");
    } catch (err: unknown) {
      console.warn(
        "[migrations] ensure materials min/max quantity columns failed (continuing):",
        (err as any)?.message || err,
      );
    }

    // Material Approval History (additive, all nullable). Existing rows keep
    // NULL ("not recorded"); nothing about existing data or approval logic
    // changes. Who/when SUBMITTED is already stored on material_submissions
    // (submitted_by, submitted_at); these add WHO/WHEN APPROVED, plus a link
    // from an approved materials row back to the submission it came from.
    try {
      const approvalTrackingCols = [
        "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS approved_by TEXT",
        "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS approved_by_name TEXT",
        "ALTER TABLE material_submissions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS source_submission_id TEXT",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS approved_by TEXT",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS approved_by_name TEXT",
        "ALTER TABLE materials ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ",
      ];
      for (const sql of approvalTrackingCols) {
        try { await query(sql); } catch { /* column may already exist */ }
      }
      console.log("[db] material approval tracking columns ensured");
    } catch (err: unknown) {
      console.warn(
        "[migrations] ensure material approval tracking columns failed (continuing):",
        (err as any)?.message || err,
      );
    }




  } catch (err: unknown) {
    console.warn(
      "[migrations] ensure material_submissions columns failed (continuing):",
      (err as any)?.message || err,
    );
  }


  // Ensure shops table has vendor_category column
  try {



  } catch (err: unknown) {
    console.warn(
      "[migrations] ensure shops columns failed (continuing):",
      (err as any)?.message || err,
    );
  }

  // Ensure boq_projects table exists (stores BOQ projects)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_projects (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        client VARCHAR(255),
        budget VARCHAR(100),
        location TEXT,
        status VARCHAR(50) DEFAULT 'draft',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await query(
      `CREATE INDEX IF NOT EXISTS idx_boq_projects_created_at ON boq_projects(created_at)`,
    );
    console.log("[db] boq_projects table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create boq_projects table:",
      (err as any)?.message || err,
    );
  }
  try {

    // Also on boq_versions for snapshots
  } catch (err: unknown) {
    console.warn('[db] Could not update boq_projects/versions columns (continuing):', (err as any)?.message || err);
  }

  // Ensure Sketch a Plan tables exist
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS sketch_plans (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        project_id VARCHAR(100),
        location TEXT,
        plan_date DATE,
        created_by VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (project_id) REFERENCES boq_projects(id) ON DELETE SET NULL
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS sketch_plan_items (
        id VARCHAR(100) PRIMARY KEY,
        plan_id VARCHAR(100) NOT NULL,
        item_name VARCHAR(255) NOT NULL,
        description TEXT,
        length DECIMAL(10, 2),
        width DECIMAL(10, 2),
        height DECIMAL(10, 2),
        qty DECIMAL(10, 2),
        unit VARCHAR(50),
        remarks TEXT,
        category TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (plan_id) REFERENCES sketch_plans(id) ON DELETE CASCADE
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS sketch_plan_images (
        id VARCHAR(100) PRIMARY KEY,
        plan_id VARCHAR(100) NOT NULL,
        item_id VARCHAR(100),
        image_url TEXT NOT NULL,
        image_name VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (plan_id) REFERENCES sketch_plans(id) ON DELETE CASCADE
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS sketch_plan_attachments (
        id VARCHAR(100) PRIMARY KEY,
        plan_id VARCHAR(100) NOT NULL,
        file_url TEXT NOT NULL,
        file_name VARCHAR(255),
        file_type VARCHAR(50),
        created_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (plan_id) REFERENCES sketch_plans(id) ON DELETE CASCADE
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS sketch_templates (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        template_data JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] Sketch a Plan tables verified/created");
  } catch (err) {
    console.warn("[db] Could not create Sketch a Plan tables:", (err as any)?.message || err);
  }

  // Add new columns for enhanced Sketch a Plan items
  try {
  } catch (err) {
    console.warn("[db] Could not add enhanced columns to sketch_plan_items:", (err as any)?.message || err);
  }

  // Ensure boq_items table exists (stores BOQ line items captured from estimators)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_items (
        id VARCHAR(100) PRIMARY KEY,
        project_id VARCHAR(100) NOT NULL,
        estimator VARCHAR(50) NOT NULL,
        table_data JSONB,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (project_id) REFERENCES boq_projects(id) ON DELETE CASCADE
      )
    `);
    await query(
      `CREATE INDEX IF NOT EXISTS idx_boq_items_project_id ON boq_items(project_id)`,
    );
    await query(
      `CREATE INDEX IF NOT EXISTS idx_boq_items_estimator ON boq_items(estimator)`,
    );
    console.log("[db] boq_items table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create boq_items table:",
      (err as any)?.message || err,
    );
  }

  // Ensure boq_versions table exists (stores BOQ versions)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_versions (
        id VARCHAR(100) PRIMARY KEY,
        project_id VARCHAR(100) NOT NULL,
        project_name VARCHAR(255),
        project_client VARCHAR(255),
        project_location TEXT,
        version_number INTEGER NOT NULL,
        status VARCHAR(50) DEFAULT 'draft',
        rejection_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        FOREIGN KEY (project_id) REFERENCES boq_projects(id) ON DELETE CASCADE,
        type VARCHAR(20) DEFAULT 'bom',
        is_locked BOOLEAN DEFAULT FALSE,
        last_template_snapshot JSONB,
        is_last_final BOOLEAN DEFAULT FALSE,
        category_order JSONB,
        UNIQUE(project_id, type, version_number)
      )
    `);
    await query(
      `CREATE INDEX IF NOT EXISTS idx_boq_versions_project_id ON boq_versions(project_id)`,
    );
    await query(
      `CREATE INDEX IF NOT EXISTS idx_boq_versions_status ON boq_versions(status)`,
    );
    console.log("[db] boq_versions table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create boq_versions table:",
      (err as any)?.message || err,
    );
  }

  // Ensure new columns exist on existing installations and populate them
  try {

    // Populate project_name, project_client and project_location from boq_projects where missing
    await query(`
      UPDATE boq_versions v
      SET project_name = p.name, project_client = p.client, project_location = p.location
      FROM boq_projects p
      WHERE v.project_id = p.id
        AND (v.project_name IS NULL OR v.project_client IS NULL OR v.project_location IS NULL)
    `);

    console.log("[db] boq_versions project_name and project_client populated");
  } catch (err: unknown) {
    console.warn("[db] Could not ensure/populate boq_versions project columns:", (err as any)?.message || err);
  }

  // Migrate boq_items to support version_id and sort_order
  try {


    console.log("[db] boq_items version_id and sort_order columns ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not migrate boq_items columns:",
      (err as any)?.message || err,
    );
  }

  // Ensure purchase_orders table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS proposals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id VARCHAR(100) NOT NULL REFERENCES boq_projects(id) ON DELETE CASCADE,
        project_name VARCHAR(255),
        vendor_id UUID NOT NULL,
        vendor_name VARCHAR(255),
        version_number INTEGER DEFAULT 1,
        status VARCHAR(50) DEFAULT 'draft',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(project_id, vendor_id, version_number)
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS proposal_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        proposal_id UUID NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
        material_id VARCHAR(255),
        template_id UUID,
        item_name VARCHAR(255) NOT NULL,
        description TEXT,
        qty DECIMAL(10,2) NOT NULL,
        unit VARCHAR(50),
        rate DECIMAL(15,2) DEFAULT 0,
        amount DECIMAL(15,2) DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Ensure template_id exists on legacy tables

    await query(`
      CREATE TABLE IF NOT EXISTS proposal_material_submissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        proposal_id UUID NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
        template_id UUID NOT NULL REFERENCES material_templates(id) ON DELETE CASCADE,
        shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        rate DECIMAL(15,2),
        unit VARCHAR(50),
        status VARCHAR(50) DEFAULT 'pending',
        rejection_reason TEXT,
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(proposal_id, template_id, shop_id)
      )
    `);

    console.log("[db] Dedicated proposals tables verified/created");
  } catch (err: unknown) {
    console.warn("[db] Could not create proposals tables:", (err as any)?.message || err);
  }

  // Fix proposals.vendor_id type - convert VARCHAR to UUID
  try {
    // Check if column exists and is VARCHAR
    const columnCheck = await query(`
      SELECT data_type FROM information_schema.columns 
      WHERE table_name = 'proposals' AND column_name = 'vendor_id'
    `);

    if (columnCheck.rows.length > 0 && columnCheck.rows[0].data_type === 'character varying') {
      console.log("[db] Migrating proposals.vendor_id from VARCHAR to UUID...");

      try {
        // Step 1: Create new UUID column

        // Step 2: Migrate data - cast vendor_id to UUID
        await query(`
          UPDATE proposals 
          SET vendor_id_uuid = vendor_id::uuid 
          WHERE vendor_id_uuid IS NULL AND vendor_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        `);

        // Step 3: Drop old constraint
        try {
          await query(`ALTER TABLE proposals DROP CONSTRAINT proposals_project_id_vendor_id_version_number_key`);
        } catch {
          // Constraint might not exist, ignore
        }

        // Step 4: Drop old column and rename new one
        await query(`ALTER TABLE proposals DROP COLUMN vendor_id`);
        await query(`ALTER TABLE proposals RENAME COLUMN vendor_id_uuid TO vendor_id`);

        // Step 5: Re-add constraint
        await query(`ALTER TABLE proposals ADD CONSTRAINT proposals_project_id_vendor_id_version_number_key UNIQUE(project_id, vendor_id, version_number)`);

        console.log("[db] ✅ Successfully migrated proposals.vendor_id to UUID");
      } catch (migrationErr) {
        console.warn("[db] Migration step failed:", (migrationErr as any)?.message);
        // Continue anyway - table might already be migrated
      }
    } else if (columnCheck.rows.length > 0 && columnCheck.rows[0].data_type === 'uuid') {
      console.log("[db] ℹ️ proposals.vendor_id is already UUID type");
    }
  } catch (err: unknown) {
    console.warn("[db] Could not check proposals.vendor_id type:", (err as any)?.message || err);
  }

  // Ensure purchase_orders table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        po_number VARCHAR(100) NOT NULL UNIQUE,
        project_id VARCHAR(100) NOT NULL,
        project_name VARCHAR(255),
        vendor_id VARCHAR(100) NOT NULL,
        vendor_name VARCHAR(255),
        subtotal DECIMAL(15,2) DEFAULT 0,
        tax DECIMAL(15,2) DEFAULT 0,
        total DECIMAL(15,2) DEFAULT 0,
        status VARCHAR(50) DEFAULT 'draft',
        requested_by VARCHAR(255),
        approval_comments TEXT,
        po_date TIMESTAMPTZ DEFAULT NOW(),
        delivery_date TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_po_number ON purchase_orders(po_number)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_project_id ON purchase_orders(project_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_vendor_id ON purchase_orders(vendor_id)`);


    console.log("[db] purchase_orders table verified/created");
  } catch (err: unknown) {
    console.warn("[db] Could not create purchase_orders table:", (err as any)?.message || err);
  }

  // Ensure purchase_order_items table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        po_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        material_id VARCHAR(100),
        item VARCHAR(255) NOT NULL,
        description TEXT,
        unit VARCHAR(50),
        qty DECIMAL(10,2) NOT NULL,
        rate DECIMAL(15,2) NOT NULL,
        amount DECIMAL(15,2) NOT NULL,
        hsn_code VARCHAR(50),
        sac_code VARCHAR(50),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_purchase_order_items_po_id ON purchase_order_items(po_id)`);
    await query(`ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS gst_percentage DECIMAL(5,2)`);
    // Ensure hsn_code and sac_code columns exist (for upgrades from older schema)
    console.log("[db] purchase_order_items table verified/created");
  } catch (err: unknown) {
    console.warn("[db] Could not create purchase_order_items table:", (err as any)?.message || err);
  }

  // Ensure po_requests table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS po_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id VARCHAR(100) NOT NULL,
        project_name VARCHAR(255) NOT NULL,
        requester_id VARCHAR(100) NOT NULL,
        requester_name VARCHAR(255) NOT NULL,
        employee_id VARCHAR(100),
        department VARCHAR(100),
        status VARCHAR(50) DEFAULT 'pending_approval',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_po_requests_requester ON po_requests(requester_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_po_requests_project ON po_requests(project_id)`);
    console.log("[db] po_requests table verified/created");
  } catch (err: unknown) {
    console.warn("[db] Could not create po_requests table:", (err as any)?.message || err);
  }

  // Ensure po_request_items table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS po_request_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        po_request_id UUID NOT NULL REFERENCES po_requests(id) ON DELETE CASCADE,
        item VARCHAR(255) NOT NULL,
        category VARCHAR(100),
        subcategory VARCHAR(100),
        unit VARCHAR(50),
        qty DECIMAL(10,2) NOT NULL,
        remarks TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_po_request_items_req_id ON po_request_items(po_request_id)`);
    // Populate original_qty from qty for existing rows
    await query(`UPDATE po_request_items SET original_qty = qty WHERE original_qty IS NULL`);
    console.log("[db] po_request_items table verified/created");
  } catch (err: unknown) {
    console.warn("[db] Could not create po_request_items table:", (err as any)?.message || err);
  }

  // Ensure boq_history table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        version_id VARCHAR(100) NOT NULL REFERENCES boq_versions(id) ON DELETE CASCADE,
        user_id VARCHAR(36) NOT NULL,
        user_full_name TEXT,
        action TEXT NOT NULL, 
        reason TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    console.log("[db] boq_history table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create boq_history table:",
      (err as any)?.message || err,
    );
  }

  // Ensure boq_history has the columns the "Change Log" (field-level
  // who-changed-what-value) feature needs. Purely additive — existing rows
  // and every existing column above are untouched.
  try {
    await query(`ALTER TABLE boq_history ADD COLUMN IF NOT EXISTS item_id VARCHAR(100)`);
    await query(`ALTER TABLE boq_history ADD COLUMN IF NOT EXISTS item_name TEXT`);
    await query(`ALTER TABLE boq_history ADD COLUMN IF NOT EXISTS field_name TEXT`);
    await query(`ALTER TABLE boq_history ADD COLUMN IF NOT EXISTS old_value TEXT`);
    await query(`ALTER TABLE boq_history ADD COLUMN IF NOT EXISTS new_value TEXT`);
    console.log("[db] boq_history change-log columns verified/added");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not add boq_history change-log columns:",
      (err as any)?.message || err,
    );
  }

  // Add foreign key constraint (ignore error if it already exists)
  try {
    await query(
      `ALTER TABLE boq_items ADD CONSTRAINT fk_boq_items_version FOREIGN KEY (version_id) REFERENCES boq_versions(id) ON DELETE CASCADE`,
    );
    console.log("[db] boq_items foreign key constraint added");
  } catch (err: unknown) {
    // Constraint might already exist, which is fine
    const errorMsg = (err as any)?.message || "";
    if (!errorMsg.includes("already exists")) {
      console.warn("[db] Warning adding foreign key constraint:", errorMsg);
    }
  }

  // Ensure step11_products table has config_name column
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS step11_products (
        id SERIAL PRIMARY KEY,
        product_id VARCHAR(100) NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        config_name VARCHAR(255) DEFAULT 'Default Configuration',
        category_id VARCHAR(255),
        subcategory_id VARCHAR(255),
        total_cost DECIMAL(15,2) DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS step11_product_items (
        id SERIAL PRIMARY KEY,
        step11_product_id INTEGER REFERENCES step11_products(id) ON DELETE CASCADE,
        material_id VARCHAR(100),
        material_name VARCHAR(255),
        unit VARCHAR(50),
        qty DECIMAL(15,2),
        rate DECIMAL(15,2),
        supply_rate DECIMAL(15,2),
        install_rate DECIMAL(15,2),
        location VARCHAR(255),
        amount DECIMAL(15,4),
        freeze_and_edit BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] step11_products and items tables ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create step11_products/step11_product_items tables:",
      (err as any)?.message || err,
    );
  }

  // Ensure boq_price_update_audit table exists — records every Update/Ignore
  // decision made from Finalize BOQ -> Price Updates, including the result of
  // syncing the rate across Manage Product, BOQ, and BOM (never Manage Materials).
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_price_update_audit (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id VARCHAR(100),
        project_name VARCHAR(255),
        material_id VARCHAR(100),
        material_name VARCHAR(255),
        product_id VARCHAR(100),
        product_name VARCHAR(255),
        shop_id VARCHAR(100),
        shop_name VARCHAR(255),
        previous_rate DECIMAL(15,2),
        new_rate DECIMAL(15,2),
        action VARCHAR(20) NOT NULL,
        manage_product_status VARCHAR(30),
        boq_status VARCHAR(30),
        bom_status VARCHAR(30),
        boq_id VARCHAR(100),
        boq_version_id VARCHAR(100),
        boq_version_number INTEGER,
        bom_id VARCHAR(100),
        bom_version_id VARCHAR(100),
        bom_version_number INTEGER,
        user_id VARCHAR(100),
        user_name VARCHAR(255),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_boq_price_update_audit_boq_version_id ON boq_price_update_audit (boq_version_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_boq_price_update_audit_project_id ON boq_price_update_audit (project_id)`);
    console.log("[db] boq_price_update_audit table ensured");
    // Ensure columns added after initial schema
    const addCols = [
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS apply_wastage BOOLEAN DEFAULT TRUE",
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS shop_name VARCHAR(255)",
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS base_qty DECIMAL(15,2)",
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS wastage_pct DECIMAL(15,4)",
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS is_project_pricing BOOLEAN DEFAULT FALSE",
      "ALTER TABLE step11_product_items ADD COLUMN IF NOT EXISTS description TEXT",
      // Manual / Excel-imported lines have no material id; "Save As" approval must not fail on them.
      "ALTER TABLE step11_product_items ALTER COLUMN material_id DROP NOT NULL",
      "ALTER TABLE product_step3_config_items ALTER COLUMN material_id DROP NOT NULL",
    ];
    for (const sql of addCols) {
      try { await query(sql); } catch { /* column may already exist */ }
    }
  } catch (err: unknown) {
    console.warn("[db] Could not ensure step11_products tables:", (err as any)?.message || err);
  }

  // ─── Generate BOM: Product Card "Save" / "Save As" feature ───────────────
  // Additive-only table. Does not touch boq_items, products, or
  // product_approvals. Tracks approval requests for manually-added
  // (Add Item) items on a Product Card, submitted either to be merged
  // into the existing product ("save") or to seed a brand new Product
  // Card ("save_as"). See docs/generate-bom-save-saveas.md for the spec.
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_manual_item_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type VARCHAR(20) NOT NULL,
        boq_item_id VARCHAR(255) NOT NULL,
        project_id VARCHAR(255),
        version_id VARCHAR(255),
        source_product_name TEXT,
        new_product_name TEXT,
        item_indexes JSONB NOT NULL DEFAULT '[]',
        items JSONB NOT NULL DEFAULT '[]',
        calculated_results JSONB,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        rejection_reason TEXT,
        requested_by VARCHAR(255),
        requested_by_name VARCHAR(255),
        approved_by VARCHAR(255),
        approved_by_name VARCHAR(255),
        created_boq_item_id VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        decided_at TIMESTAMP,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] boq_manual_item_requests table ensured");
  } catch (err: unknown) {
    console.warn("[db] Could not ensure boq_manual_item_requests table:", (err as any)?.message || err);
  }

  // Ensure Step 3 (configuration step) separate tables
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS product_step3_config (
        id SERIAL PRIMARY KEY,
        product_id VARCHAR(100) NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        config_name VARCHAR(255) DEFAULT 'Default',
        category_id VARCHAR(255),
        subcategory_id VARCHAR(255),
        total_cost DECIMAL(15,2) DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS product_step3_config_items (
        id SERIAL PRIMARY KEY,
        step3_config_id INTEGER REFERENCES product_step3_config(id) ON DELETE CASCADE,
        material_id VARCHAR(100),
        material_name VARCHAR(255),
        unit VARCHAR(50),
        qty DECIMAL(15,2),
        rate DECIMAL(15,2),
        supply_rate DECIMAL(15,2),
        install_rate DECIMAL(15,2),
        location VARCHAR(255),
        amount DECIMAL(15,4),
        freeze_and_edit BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] product_step3_config tables ensured");

    // Add new BOQ architecture columns (safe, idempotent)

    // Explicitly upgrade types if they already exist with old restrictive types
    await query(`ALTER TABLE product_step3_config ALTER COLUMN wastage_pct_default TYPE DECIMAL(15,4)`);
    await query(`ALTER TABLE product_step3_config_items ALTER COLUMN wastage_pct TYPE DECIMAL(15,4)`);
    await query(`ALTER TABLE product_step3_config_items ADD COLUMN IF NOT EXISTS description TEXT`);
    await query(`ALTER TABLE product_approval_items ADD COLUMN IF NOT EXISTS description TEXT`);

    console.log("[db] product_step3_config BOQ columns ensured and types upgraded");
  } catch (err: unknown) {
    console.warn("[db] Could not ensure product_step3_config tables:", (err as any)?.message || err);
  }

  // Ensure boq_items has a user_added flag (only items explicitly saved via Add Product)
  try {

    console.log("[db] boq_items user_added column ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not ensure user_added column on boq_items:",
      (err as any)?.message || err,
    );
  }

  // Ensure boq_items has a precomputed computed_value column for fast project value aggregation
  try {

    console.log("[db] boq_items computed_value column ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not ensure computed_value column on boq_items:",
      (err as any)?.message || err,
    );
  }

  // Ensure material_templates table has vendor_category, tax_code_type, and tax_code_value columns
  try {

    // Ensure column exists; then ensure the CHECK constraint allows NULL or the allowed values
    // Drop old constraint if it exists (safely), then add a correct one that allows NULL
    try {
      await query(`ALTER TABLE material_templates DROP CONSTRAINT IF EXISTS material_templates_tax_code_type_check`);
    } catch (dropErr) {
      // ignore
    }
    await query(`ALTER TABLE material_templates ADD CONSTRAINT material_templates_tax_code_type_check CHECK (tax_code_type IS NULL OR tax_code_type IN ('hsn', 'sac'))`);







    console.log("[db] material_templates/submissions hsn/sac/image/metaltype/brandname/dimensions/finishtype columns ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not ensure material_templates columns:",
      (err as any)?.message || err,
    );
  }

  // Ensure materials table has vendor_category, template_id, and optional tax columns
  try {
    console.log("[db] materials vendor/template/tax/techspec/extra columns ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not ensure materials vendor/template/tax columns:",
      (err as any)?.message || err,
    );
  }

  // Performance fix: materials table was missing indexes on the columns
  // /api/materials filters and sorts by (approved, shop_id, template_id,
  // created_at), so as material count grows every load did a full table
  // scan. These are additive (IF NOT EXISTS) and do not touch any data.
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_materials_approved ON materials (approved)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_materials_shop_id ON materials (shop_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_materials_template_id ON materials (template_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_materials_created_at ON materials (created_at DESC)`);
    await query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'archive_records') THEN
          CREATE INDEX IF NOT EXISTS idx_archive_records_module_status ON archive_records (module, status);
          CREATE INDEX IF NOT EXISTS idx_archive_records_origin_id ON archive_records (origin_id);
        END IF;
      END $$;
    `);
    console.log("[db] materials/archive_records performance indexes ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not ensure materials performance indexes:",
      (err as any)?.message || err,
    );
  }

  // Create vendor_categories table for centralized vendor category management
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS vendor_categories (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL UNIQUE,
        description TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] vendor_categories table ensured");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create vendor_categories table:",
      (err as any)?.message || err,
    );
  }

  // Create boq_templates table for reusable BOQ finalize layouts
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS boq_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL UNIQUE,
        config JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] boq_templates table verified/created");

    // NEW: Create bom_templates table for reusable BOM item cards (Generate BOM)
    await query(`
      CREATE TABLE IF NOT EXISTS bom_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL UNIQUE,
        config JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[db] bom_templates table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create boq_templates table:",
      (err as any)?.message || err,
    );
  }

  // Ensure alerts table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS alerts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        info JSONB,
        is_read BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);

    // boq_versions type/is_locked/last_template_snapshot/is_last_final columns
    // are now handled in the consolidated migration block above (lines ~263-280)
  } catch (err: unknown) {
    console.warn("[migrations] failed:", (err as any)?.message || err);
  }

  // Ensure global_settings table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS global_settings (
        id VARCHAR(50) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    // Seed default terms and conditions if not exists
    const existing = await query(`SELECT * FROM global_settings WHERE id = 'terms_and_conditions'`);
    if (existing.rows.length === 0) {
      await query(`INSERT INTO global_settings (id, value) VALUES ('terms_and_conditions', '"Standard Terms: 1. Final payment as per BOQ measurements. 2. Any additional items extra."')`);
    }
    console.log("[db] global_settings table verified/created");
  } catch (err: unknown) {
    console.warn(
      "[db] Could not create global_settings table:",
      (err as any)?.message || err,
    );
  }

  // Ensure site_report tables exist (budget_exceed_logs removed per request)
  try {

    // --- SITE REPORT MODULE TABLES ---
    await query(`
      CREATE TABLE IF NOT EXISTS site_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id TEXT NOT NULL,
        project_name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        report_date TIMESTAMPTZ DEFAULT NOW(),
        summary TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS site_report_tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        site_report_id UUID NOT NULL REFERENCES site_reports(id) ON DELETE CASCADE,
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        item_name TEXT NOT NULL,
        task_description TEXT,
        completion_percentage INTEGER NOT NULL DEFAULT 0,
        status TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS site_report_labours (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID NOT NULL REFERENCES site_report_tasks(id) ON DELETE CASCADE,
        labour_name TEXT,
        count INTEGER NOT NULL DEFAULT 1,
        in_time TEXT,
        out_time TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS site_report_media (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID NOT NULL REFERENCES site_report_tasks(id) ON DELETE CASCADE,
        file_url TEXT NOT NULL,
        file_type TEXT NOT NULL,
        file_name TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS site_report_issues (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID NOT NULL REFERENCES site_report_tasks(id) ON DELETE CASCADE,
        description TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS site_report_materials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id UUID NOT NULL REFERENCES site_report_tasks(id) ON DELETE CASCADE,
        material_name TEXT NOT NULL,
        quantity DECIMAL NOT NULL DEFAULT 1,
        unit TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS email_groups (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS email_group_members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id UUID NOT NULL REFERENCES email_groups(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log("[db] site_report tables ensured");

  } catch (err: unknown) {
    console.warn(
      "[db] Could not create site_report tables:",
      (err as any)?.message || err,
    );
  }

  // ============================================================
  // Site-wide performance fix: almost every page filters or joins
  // by a foreign-key column (project_id, version_id, proposal_id,
  // po_id, etc.) but Postgres does NOT auto-index those columns
  // (only the primary key gets one automatically). As data grows,
  // every page load on every module below was doing a full table
  // scan. This block adds the missing indexes, additively and
  // idempotently (CREATE INDEX IF NOT EXISTS never touches or
  // removes any existing data/column/table). Each statement is
  // tried independently so a single failure (e.g. a table that
  // doesn't exist on some installs) never blocks the others or
  // crashes the server.
  // ============================================================
  {
    const perfIndexes: { name: string; sql: string }[] = [
      // Sketch plans
      { name: "idx_sketch_plans_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_sketch_plans_project_id ON sketch_plans (project_id)` },
      { name: "idx_sketch_plan_items_plan_id", sql: `CREATE INDEX IF NOT EXISTS idx_sketch_plan_items_plan_id ON sketch_plan_items (plan_id)` },
      { name: "idx_sketch_plan_images_plan_id", sql: `CREATE INDEX IF NOT EXISTS idx_sketch_plan_images_plan_id ON sketch_plan_images (plan_id)` },
      { name: "idx_sketch_plan_attachments_plan_id", sql: `CREATE INDEX IF NOT EXISTS idx_sketch_plan_attachments_plan_id ON sketch_plan_attachments (plan_id)` },
      { name: "idx_sketch_plan_locks_plan_id", sql: `CREATE INDEX IF NOT EXISTS idx_sketch_plan_locks_plan_id ON sketch_plan_locks (plan_id)` },
      // BOQ core (biggest win: BOQ items/versions load on every project open)
      { name: "idx_boq_items_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_items_project_id ON boq_items (project_id)` },
      { name: "idx_boq_items_version_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_items_version_id ON boq_items (version_id)` },
      { name: "idx_boq_versions_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_versions_project_id ON boq_versions (project_id)` },
      { name: "idx_boq_history_version_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_history_version_id ON boq_history (version_id)` },
      { name: "idx_boq_manual_item_requests_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_manual_item_requests_project_id ON boq_manual_item_requests (project_id)` },
      { name: "idx_boq_manual_item_requests_version_id", sql: `CREATE INDEX IF NOT EXISTS idx_boq_manual_item_requests_version_id ON boq_manual_item_requests (version_id)` },
      // Proposals
      { name: "idx_proposals_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_proposals_project_id ON proposals (project_id)` },
      { name: "idx_proposal_items_proposal_id", sql: `CREATE INDEX IF NOT EXISTS idx_proposal_items_proposal_id ON proposal_items (proposal_id)` },
      { name: "idx_proposal_material_submissions_proposal_id", sql: `CREATE INDEX IF NOT EXISTS idx_proposal_material_submissions_proposal_id ON proposal_material_submissions (proposal_id)` },
      { name: "idx_proposal_material_submissions_template_id", sql: `CREATE INDEX IF NOT EXISTS idx_proposal_material_submissions_template_id ON proposal_material_submissions (template_id)` },
      { name: "idx_proposal_material_submissions_shop_id", sql: `CREATE INDEX IF NOT EXISTS idx_proposal_material_submissions_shop_id ON proposal_material_submissions (shop_id)` },
      // Purchase orders / PO requests
      { name: "idx_purchase_orders_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_purchase_orders_project_id ON purchase_orders (project_id)` },
      { name: "idx_purchase_order_items_po_id", sql: `CREATE INDEX IF NOT EXISTS idx_purchase_order_items_po_id ON purchase_order_items (po_id)` },
      { name: "idx_po_requests_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_po_requests_project_id ON po_requests (project_id)` },
      { name: "idx_po_request_items_po_request_id", sql: `CREATE INDEX IF NOT EXISTS idx_po_request_items_po_request_id ON po_request_items (po_request_id)` },
      // Site reports
      { name: "idx_site_reports_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_reports_project_id ON site_reports (project_id)` },
      { name: "idx_site_report_tasks_project_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_report_tasks_project_id ON site_report_tasks (project_id)` },
      { name: "idx_site_report_labours_site_report_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_report_labours_site_report_id ON site_report_labours (site_report_id)` },
      { name: "idx_site_report_media_task_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_report_media_task_id ON site_report_media (task_id)` },
      { name: "idx_site_report_issues_task_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_report_issues_task_id ON site_report_issues (task_id)` },
      { name: "idx_site_report_materials_task_id", sql: `CREATE INDEX IF NOT EXISTS idx_site_report_materials_task_id ON site_report_materials (task_id)` },
      // Email groups
      { name: "idx_email_group_members_group_id", sql: `CREATE INDEX IF NOT EXISTS idx_email_group_members_group_id ON email_group_members (group_id)` },
      // Products page (the heavy /api/products query joins/unions these)
      { name: "idx_step11_products_product_id", sql: `CREATE INDEX IF NOT EXISTS idx_step11_products_product_id ON step11_products (product_id)` },
      { name: "idx_step11_product_items_step11_product_id", sql: `CREATE INDEX IF NOT EXISTS idx_step11_product_items_step11_product_id ON step11_product_items (step11_product_id)` },
      { name: "idx_step11_product_items_material_id", sql: `CREATE INDEX IF NOT EXISTS idx_step11_product_items_material_id ON step11_product_items (material_id)` },
      { name: "idx_product_step3_config_product_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_step3_config_product_id ON product_step3_config (product_id)` },
      { name: "idx_product_step3_config_items_step3_config_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_step3_config_items_step3_config_id ON product_step3_config_items (step3_config_id)` },
      { name: "idx_product_step3_config_items_material_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_step3_config_items_material_id ON product_step3_config_items (material_id)` },
      { name: "idx_product_approvals_latest", sql: `CREATE INDEX IF NOT EXISTS idx_product_approvals_latest ON product_approvals (product_id, config_name, created_at DESC)` },
      { name: "idx_product_approvals_status", sql: `CREATE INDEX IF NOT EXISTS idx_product_approvals_status ON product_approvals (status)` },
      { name: "idx_step11_products_product_name", sql: `CREATE INDEX IF NOT EXISTS idx_step11_products_product_name ON step11_products (product_name)` },
      { name: "idx_product_step3_config_product_name", sql: `CREATE INDEX IF NOT EXISTS idx_product_step3_config_product_name ON product_step3_config (product_name)` },
      { name: "idx_product_approvals_product_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_approvals_product_id ON product_approvals (product_id)` },
      { name: "idx_product_approval_items_approval_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_approval_items_approval_id ON product_approval_items (approval_id)` },
      { name: "idx_product_approval_items_material_id", sql: `CREATE INDEX IF NOT EXISTS idx_product_approval_items_material_id ON product_approval_items (material_id)` },
      // Manage Product page: /api/products joins these on LOWER(TRIM(...)),
      // which a plain column index cannot serve — needs a matching
      // expression index, or Postgres still has to scan+compute for every row.
      { name: "idx_material_subcategories_lower_trim_name_cat", sql: `CREATE INDEX IF NOT EXISTS idx_material_subcategories_lower_trim_name_cat ON material_subcategories (LOWER(TRIM(name)), LOWER(TRIM(category)))` },
      { name: "idx_material_categories_lower_trim_name", sql: `CREATE INDEX IF NOT EXISTS idx_material_categories_lower_trim_name ON material_categories (LOWER(TRIM(name)))` },
      { name: "idx_products_lower_trim_subcategory", sql: `CREATE INDEX IF NOT EXISTS idx_products_lower_trim_subcategory ON products (LOWER(TRIM(subcategory)))` },
      { name: "idx_products_lower_trim_category", sql: `CREATE INDEX IF NOT EXISTS idx_products_lower_trim_category ON products (LOWER(TRIM(category)))` },
      // Speeds up the DISTINCT ON (product_id, config_name) ... ORDER BY
      // ... created_at DESC pattern used repeatedly for approvals.
      { name: "idx_product_approvals_product_config_created", sql: `CREATE INDEX IF NOT EXISTS idx_product_approvals_product_config_created ON product_approvals (product_id, config_name, created_at DESC)` },
      { name: "idx_product_approvals_status", sql: `CREATE INDEX IF NOT EXISTS idx_product_approvals_status ON product_approvals (status)` },
    ];

    let ok = 0, skipped = 0;
    for (const idx of perfIndexes) {
      try {
        await query(idx.sql);
        ok++;
      } catch (e: any) {
        // Table/column doesn't exist on this install, or already covered
        // by an existing index/constraint — safe to skip, nothing else
        // is affected.
        skipped++;
      }
    }
    console.log(`[db] site-wide performance indexes ensured (${ok} applied, ${skipped} skipped)`);
  }

  // GET /api/budget-exceed-logs/:projectId (table removed)
  app.get("/api/budget-exceed-logs/:projectId", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ logs: [] });
  });

  // POST /api/budget-exceed-logs (table removed)
  app.post("/api/budget-exceed-logs", authMiddleware, async (_req: Request, res: Response) => {
    res.status(410).json({ message: "budget_exceed_logs table has been removed" });
  });

  // In-memory fallback storage for messages when DB is unreachable (development only)
  let inMemoryMessages: any[] = [];
  let inMemoryMessagesEnabled = false;

  // ====== PUBLIC AUTH ROUTES ======

  await registerVendorOnboardingRoutes(app);

  // POST /api/auth/signup - Register a new user
  app.post("/api/auth/signup", async (req: Request, res: Response) => {
    try {
      const {
        username,
        password,
        role,
        fullName,
        mobileNumber,
        department,
        employeeCode,
        companyName,
        gstNumber,
        businessAddress,
      } = req.body;

      console.log("[signup] Received signup request:", {
        username,
        role,
        hasPassword: !!password,
        hasFullName: !!fullName,
        hasMobileNumber: !!mobileNumber,
      });

      if (!username || !password) {
        res.status(400).json({ message: "Username and password are required" });
        return;
      }

      if (!role) {
        res.status(400).json({ message: "Role is required" });
        return;
      }

      // Vendors: either claim the shop that carries their email (no approval), or
      // send one form with the shop details for a single approval.
      if (role === "supplier") {
        const email = normalizeEmail(username);
        if (await findUserByEmail(email)) {
          res.status(409).json({ message: "An account with this email already exists. Please log in." });
          return;
        }
        const invited = await findShopByVendorEmail(email);
        const claim = invited && invited.owner_role !== "supplier" ? invited : null;
        if (invited && !claim) {
          res.status(409).json({ message: "This shop already has a vendor login. Contact the Purchase Team." });
          return;
        }
        const shop = req.body.shop;
        if (!claim) {
          const problem = newShopProblem(shop);
          if (problem) {
            res.status(400).json({ message: problem });
            return;
          }
          const duplicate = await findDuplicateShop(shop);
          if (duplicate) {
            res.status(409).json({
              message: `"${duplicate.name}" is already registered. Ask the Purchase Team to add ${email} to that shop, then sign up again.`,
            });
            return;
          }
        }

        const vendor = await storage.createUser({
          username: email,
          password,
          role,
          fullName,
          mobileNumber,
          companyName: claim ? claim.name : String(shop.name).trim(),
          gstNumber: claim ? null : shop.gstNo || null,
          businessAddress: claim ? claim.location : shop.location,
        });
        try {
          if (claim) {
            await linkVendorToShop(vendor.id, email);
          } else {
            await query("UPDATE users SET approved = 'pending' WHERE id = $1", [vendor.id]);
            await insertVendorShop(vendor.id, email, shop);
          }
        } catch (err) {
          // Never leave a login behind without its shop.
          await query("DELETE FROM users WHERE id = $1", [vendor.id]);
          throw err;
        }

        const { password: _pw, ...safeVendor } = vendor;
        res.status(201).json({
          message: claim ? "Account created and linked to your shop" : "Registration submitted for approval",
          linkedShop: claim ? claim.name : null,
          user: { ...safeVendor, approved: claim ? "approved" : "pending" },
        });
        return;
      }

      // Check if user already exists
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        console.log("[signup] User already exists:", username);
        res.status(409).json({ message: "User already exists" });
        return;
      }

      // Create new user - pre_sales and contractor don't need extra fields
      console.log("[signup] Creating user with role:", role);
      const user = await storage.createUser({
        username,
        password,
        role: role || "user",
        fullName,
        mobileNumber,
        department: role === "pre_sales" || role === "contractor" ? null : department,
        employeeCode: role === "pre_sales" || role === "contractor" ? null : employeeCode,
        companyName: role === "supplier" ? companyName : null,
        gstNumber: role === "supplier" ? gstNumber : null,
        businessAddress: role === "supplier" ? businessAddress : null,
      });

      console.log("[signup] User created successfully:", user.id);

      // ✅ NEW: ensure approval columns exist + mark supplier as pending (DB controls approval)
      try {



        const approvedValue = role === "supplier" ? "pending" : "approved";
        await query(`UPDATE users SET approved = $2 WHERE id = $1`, [
          user.id,
          approvedValue,
        ]);
        console.log(`[signup] User ${user.id} approved status set to: ${approvedValue}`);
      } catch (err: unknown) {
        console.warn(
          "[signup] could not set approval status (continuing):",
          (err as any)?.message || err,
        );
      }

      // TODO: Store additional profile information in a separate table
      // For now, just log the additional data
      console.log(`New user registered:`, {
        id: user.id,
        username: user.username,
        role: user.role,
        fullName,
        mobileNumber,
        department,
        employeeCode,
        companyName,
        gstNumber,
        businessAddress,
      });

      // Return user without password (NO AUTO-LOGIN, NO TOKEN)
      const { password: _, ...userWithoutPassword } = user;
      res.status(201).json({
        message: "User created successfully",
        user: userWithoutPassword,
      });
    } catch (error: any) {
      console.error("[signup] Error:", {
        message: error?.message,
        code: error?.code,
        detail: error?.detail,
        fullError: error,
      });

      // Provide more specific error messages
      if (error.code === "23505") {
        // Unique constraint violation
        res.status(409).json({ message: "Username already exists" });
      } else if (error.message?.includes("not null")) {
        res.status(400).json({ message: "Missing required field: " + error.message });
      } else {
        res.status(500).json({ message: "Signup failed: " + (error?.message || "Unknown error") });
      }
    }
  });

  // POST /api/auth/login - Login user
  app.post("/api/auth/login", async (req: Request, res: Response) => {
    try {
      const { username, password } = req.body;

      if (!username || !password) {
        res.status(400).json({ message: "Username and password are required" });
        return;
      }

      // Find user by username
      let user =
        (await storage.getUserByUsername(username)) ||
        (await storage.getUserByUsername(normalizeEmail(username)));
      // Debug logging
      // eslint-disable-next-line no-console
      console.log(
        `[auth] login attempt for username=${username} found=${!!user}`,
      );

      if (!user) {
        res.status(401).json({ message: "Invalid credentials" });
        return;
      }

      // Compare password
      const isPasswordValid = await comparePasswords(password, user.password);
      // eslint-disable-next-line no-console
      console.log(
        `[auth] password valid=${isPasswordValid} for username=${username}`,
      );
      if (!isPasswordValid) {
        res.status(401).json({ message: "Invalid credentials" });
        return;
      }

      // Pick up a shop the Purchase Team tagged with this vendor's email.
      if (user.role === "supplier" && user.approved !== "rejected") {
        try {
          if (await linkVendorToShop(user.id, user.username)) {
            user = (await storage.getUser(user.id)) || user;
          }
        } catch (e) {
          console.error("[auth] could not link vendor to shop", e);
        }
      }

      // Check approval status for suppliers
      if (user.role === "supplier" && user.approved !== "approved") {
        if (user.approved === "pending") {
          res.status(403).json({
            message: "Account is under review. Please wait for approval.",
          });
          return;
        } else if (user.approved === "rejected") {
          res.status(403).json({
            message: `Account rejected: ${user.approvalReason || "No reason provided"
              }`,
          });
          return;
        }
      }

      if (user.role === "supplier" && (await mustChangePassword(user.id))) {
        res.status(403).json({ message: "Set your own password to continue.", mustChangePassword: true });
        return;
      }

      // Generate token
      const token = generateToken(user);

      // Return user WITHOUT password
      let { password: _, ...userWithoutPassword } = user as any;

      if (user.role === 'supplier') {
        try {
          const shopRes = await query('SELECT id::text FROM shops WHERE owner_id::text = $1', [user.id]);
          if (shopRes.rows.length > 0) {
            userWithoutPassword.shopId = shopRes.rows[0].id;
          }
        } catch (e) {
          console.error("[auth] failed to fetch shop for supplier", e);
        }
      }

      res.json({
        message: "Login successful",
        user: userWithoutPassword,
        token,
      });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // POST /api/auth/forgot-password - Request password reset
  app.post("/api/auth/forgot-password", async (req: Request, res: Response) => {
    try {
      const { email, newPassword } = req.body;

      if (!email || !newPassword) {
        res.status(400).json({ message: "Email and new password are required" });
        return;
      }

      // Check if user exists
      const user = await storage.getUserByUsername(email);
      if (!user) {
        res.status(200).json({
          message: "Password updated successfully",
        });
        return;
      }

      if (storage.updateUserPassword) {
        const hashedPassword = await hashPassword(newPassword);
        await storage.updateUserPassword(user.id, hashedPassword);
        await markPasswordChanged(user.id);

        // Send email notification
        await sendPasswordUpdatedEmail(email, user.fullName || user.username);
      }

      console.log(`Password updated for: ${email}`);
      res
        .status(200)
        .json({ message: "Password updated successfully" });
    } catch (error) {
      console.error("Forgot password error:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // ====== PROTECTED ROUTES ======

  // DEV-ONLY: list all in-memory users (no passwords) for debugging
  if (process.env.NODE_ENV !== "production") {
    app.get("/api/debug/users", async (_req, res) => {
      try {
        // storage.getAllUsers returns users with hashed passwords; omit password
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const all = (await (storage as any).getAllUsers()) as any[];
        const sanitized = all.map((u) => {
          const { password: _pw, ...rest } = u;
          return rest;
        });
        res.json({ users: sanitized });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("/api/debug/users failed", err);
        res.status(500).json({ message: "debug endpoint error" });
      }
    });
  }

  // GET /api/auth/me - Get current user profile
  app.get(
    "/api/auth/me",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        if (!req.user) {
          res.status(401).json({ message: "Unauthorized" });
          return;
        }

        const user = await storage.getUser(req.user.id);
        if (!user) {
          res.status(404).json({ message: "User not found" });
          return;
        }

        let { password: _, ...userWithoutPassword } = user as any;

        if (user.role === 'supplier') {
          try {
            const shopRes = await query('SELECT id::text FROM shops WHERE owner_id::text = $1', [user.id]);
            if (shopRes.rows.length > 0) {
              userWithoutPassword.shopId = shopRes.rows[0].id;
            }
          } catch (e) {
            console.error("[auth/me] failed to fetch shop for supplier", e);
          }
        }

        res.json(userWithoutPassword);
      } catch (error) {
        console.error("Get profile error:", error);
        res.status(500).json({ message: "Internal server error" });
      }
    },
  );

  // ======================================================================
  // ✅ SUPPLIER APPROVAL ROUTES (ADMIN ONLY)
  // ======================================================================

  // GET /api/suppliers-pending-approval - list suppliers pending/rejected (not approved)
  app.get(
    "/api/suppliers-pending-approval",
    authMiddleware,
    requireRole("admin"),
    async (_req: Request, res: Response) => {
      try {



        const result = await query(
          `SELECT id, username, role, approved, approval_reason
           FROM users
           WHERE role = 'supplier' AND approved IS DISTINCT FROM 'approved'
           ORDER BY username ASC`,
        );

        res.json({ suppliers: result.rows });
      } catch (err: any) {
        console.error("/api/suppliers-pending-approval error", err);
        res.status(500).json({ message: "failed to list pending suppliers" });
      }
    },
  );

  // POST /api/suppliers/:id/approve - approve supplier
  app.post(
    "/api/suppliers/:id/approve",
    authMiddleware,
    requireRole("admin"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;




        const result = await query(
          `UPDATE users
           SET approved = 'approved', approval_reason = NULL
           WHERE id = $1 AND role = 'supplier'
           RETURNING id, username, role, approved, approval_reason`,
          [id],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Supplier not found" });
          return;
        }

        await approveShopsOfVendor(String(id));
        res.json({ supplier: result.rows[0] });
      } catch (err: any) {
        console.error("/api/suppliers/:id/approve error", err);
        res.status(500).json({ message: "failed to approve supplier" });
      }
    },
  );

  // POST /api/suppliers/:id/reject - reject supplier with reason
  app.post(
    "/api/suppliers/:id/reject",
    authMiddleware,
    requireRole("admin"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        const reason = req.body?.reason || null;




        const result = await query(
          `UPDATE users
           SET approved = 'rejected', approval_reason = $2
           WHERE id = $1 AND role = 'supplier'
           RETURNING id, username, role, approved, approval_reason`,
          [id, reason],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Supplier not found" });
          return;
        }

        res.json({ supplier: result.rows[0] });
      } catch (err: any) {
        console.error("/api/suppliers/:id/reject error", err);
        res.status(500).json({ message: "failed to reject supplier" });
      }
    },
  );

  // ======================================================================
  // ✅ ADDED: UI COMPAT ROUTES (YOUR FRONTEND CALLS /api/admin/...)
  // ======================================================================

  // GET /api/admin/pending-suppliers (frontend expects this)
  app.get(
    "/api/admin/pending-suppliers",
    authMiddleware,
    requireRole("admin"),
    async (_req: Request, res: Response) => {
      try {



        // Only PENDING suppliers (so the page won't show approved ones)
        const result = await query(
          `SELECT u.id, u.username, u.role, u.approved, u.approval_reason, u.created_at,
                  u.full_name, u.mobile_number, to_jsonb(s) AS shop
           FROM users u
           LEFT JOIN LATERAL (
             SELECT * FROM shops WHERE owner_id::text = u.id::text ORDER BY created_at DESC LIMIT 1
           ) s ON true
           WHERE u.role = 'supplier' AND u.approved = 'pending'
           ORDER BY u.created_at DESC`,
        );

        res.json({ suppliers: result.rows });
      } catch (err: any) {
        console.error("/api/admin/pending-suppliers error", err);
        res.status(500).json({ message: "failed to list pending suppliers" });
      }
    },
  );

  // POST /api/admin/suppliers/:id/approve (frontend expects this)
  app.post(
    "/api/admin/suppliers/:id/approve",
    authMiddleware,
    requireRole("admin"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;




        const result = await query(
          `UPDATE users
           SET approved = 'approved', approval_reason = NULL
           WHERE id = $1 AND role = 'supplier'
           RETURNING id, username, role, approved, approval_reason`,
          [id],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Supplier not found" });
          return;
        }

        await approveShopsOfVendor(String(id));
        res.json({ supplier: result.rows[0] });
      } catch (err: any) {
        console.error("/api/admin/suppliers/:id/approve error", err);
        res.status(500).json({ message: "failed to approve supplier" });
      }
    },
  );

  // POST /api/admin/suppliers/:id/reject (frontend expects this)
  app.post(
    "/api/admin/suppliers/:id/reject",
    authMiddleware,
    requireRole("admin"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        const reason = req.body?.reason || null;




        const result = await query(
          `UPDATE users
           SET approved = 'rejected', approval_reason = $2
           WHERE id = $1 AND role = 'supplier'
           RETURNING id, username, role, approved, approval_reason`,
          [id, reason],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Supplier not found" });
          return;
        }

        res.json({ supplier: result.rows[0] });
      } catch (err: any) {
        console.error("/api/admin/suppliers/:id/reject error", err);
        res.status(500).json({ message: "failed to reject supplier" });
      }
    },
  );

  // ====== SHOPS & MATERIALS API ======

  // GET /api/shops - list shops
  app.get("/api/shops", async (req, res) => {
    try {
      // Return shops that are not explicitly rejected
      const result = await query(
        "SELECT * FROM shops WHERE approved IS NOT FALSE ORDER BY name ASC",
      );

      const archivedIds = await archiveService.getArchivedItemIds('shops');
      const trashedIds = await archiveService.getTrashedItemIds('shops');
      const archivedSet = new Set(archivedIds);
      const trashedSet = new Set(trashedIds);
      const filtered = result.rows.filter(r => !archivedSet.has(r.id) && !trashedSet.has(r.id));

      res.json({ shops: filtered.map(r => shopForViewer(req, r)) });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("/api/shops error", err);
      res.status(500).json({ message: "failed to list shops" });
    }
  });

  // POST /api/shops - create shop (authenticated)
  app.post(
    "/api/shops",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        if (!req.user) {
          res
            .status(401)
            .json({ message: "Unauthorized: user not authenticated" });
          return;
        }

        // Suppliers are only ever supposed to own one shop. Without this check, a
        // supplier landing back on the "Add Shop" registration screen (e.g. after a
        // transient error re-showing that form) could submit again and create a second,
        // duplicate shop row for the same business. Scoped to role === "supplier" only,
        // so admin/software_team/purchase_team shop creation (e.g. bulk upload) is unaffected.
        if (req.user.role === "supplier") {
          const existingShop = await query(
            "SELECT id FROM shops WHERE owner_id = $1 LIMIT 1",
            [req.user.id],
          );
          if (existingShop.rows.length > 0) {
            res.status(409).json({
              message:
                "You already have a shop registered on this account. Please refresh the page instead of submitting again.",
            });
            return;
          }
        }

        const body = req.body || {};
        const id = randomUUID();

        let vendorEmail = "";
        if (req.user.role === "supplier") {
          if (await linkVendorToShop(req.user.id, req.user.username)) {
            res.status(409).json({ message: "Your shop is already registered. Please refresh the page." });
            return;
          }
          const duplicate = await findDuplicateShop(body);
          if (duplicate) {
            res.status(409).json({
              message: `"${duplicate.name}" is already registered. Ask the Purchase Team to add your email to that shop.`,
            });
            return;
          }
        } else if (canSeeVendorEmail(req) || (req as any).__permGranted) {
          vendorEmail = normalizeEmail(body.vendorEmail);
          const problem = vendorEmail ? await vendorEmailProblem(vendorEmail, null) : null;
          if (problem) {
            res.status(409).json({ message: problem });
            return;
          }
        }

        const categories = Array.isArray(body.categories)
          ? body.categories
          : [];

        // eslint-disable-next-line no-console
        console.log(
          `[POST /api/shops] inserting shop: name=${body.name}, owner_id=${req.user.id}`,
        );

        const result = await query(
          `INSERT INTO shops (id, name, location, phoneCountryCode, contactNumber, city, state, country, pincode, image, rating, categories, gstNo, vendor_category, owner_id, approved, new_location, terms_and_conditions, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now())
           RETURNING *`,
          [
            id,
            body.name,
            body.location || null, // This is "Address" in UI
            body.phoneCountryCode || "+91",
            body.contactNumber,
            body.city || null,
            body.state || null,
            body.country || null,
            body.pincode || null,
            body.image || null,
            body.rating || 0,
            JSON.stringify(categories),
            body.gstNo || null,
            body.vendor_category || null,
            req.user.id,
            false,
            body.new_location || null,
            body.terms_and_conditions || null,
          ],
        );

        if (!result.rows || result.rows.length === 0) {
          res
            .status(500)
            .json({ message: "failed to create shop - no rows returned" });
          return;
        }

        const shop = result.rows[0];
        if (req.user.role === "supplier") vendorEmail = normalizeEmail(req.user.username);
        if (vendorEmail) {
          await setShopVendorEmail(shop.id, vendorEmail);
          shop.vendor_email = vendorEmail;
        }

        res.status(201).json({ shop });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("create shop error", err);
        const errMessage = err instanceof Error ? err.message : String(err);
        res
          .status(500)
          .json({ message: "failed to create shop", error: errMessage });
      }
    },
  );


  // ====== SKETCH A PLAN ROUTES (Moved for route precedence) ======

  // GET /api/materials/search - Search materials, templates, and products
  app.get("/api/materials/search", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { q } = req.query;
      const hasQuery = q && typeof q === "string" && q.trim().length > 0;
      const searchPattern = hasQuery ? `%${q}%` : null;

      let materialsRows: any[] = [];
      let templatesRows: any[] = [];
      let productsRows: any[] = [];

      try {
        // Multi-word search optimization
        const queryStr = String(q || "").trim();
        const words = queryStr.split(/\s+/).filter(w => w.length > 0);
        const searchPattern = words.length > 0 ? `%${words.join('%')}%` : '%';
        const compactPattern = queryStr ? `%${queryStr.replace(/\s+/g, "")}%` : '%';

        // Query materials table
        const materialsRes = hasQuery
          ? await query(`
              SELECT m.id::text, m.name, COALESCE(m.code,'') as code, m.rate, m.unit, m.category, COALESCE(m.image, t.image) as image, m.is_project_pricing, 'Material' as type, m.technicalspecification as description
              FROM materials m 
              LEFT JOIN material_templates t ON m.template_id = t.id 
              WHERE (m.name ILIKE $1 OR REPLACE(m.name, ' ', '') ILIKE $2
                 OR COALESCE(m.code,'') ILIKE $1 OR COALESCE(m.category,'') ILIKE $1)
                 AND m.approved IS TRUE AND COALESCE(m.disabled, false) = false
              ORDER BY m.name ASC LIMIT 100`, [searchPattern, compactPattern])
          : await query(`SELECT m.id::text, m.name, COALESCE(m.code,'') as code, m.rate, m.unit, m.category, COALESCE(m.image, t.image) as image, m.is_project_pricing, 'Material' as type, m.technicalspecification as description FROM materials m LEFT JOIN material_templates t ON m.template_id = t.id WHERE m.approved IS TRUE AND COALESCE(m.disabled, false) = false ORDER BY m.name ASC LIMIT 100`);
        materialsRows = materialsRes.rows || [];

        // Query templates table
        const templatesRes = hasQuery
          ? await query(`
              SELECT id::text, name, COALESCE(code,'') as code, null as rate, null as unit, COALESCE(category,'') as category, image, 'Template' as type, null as description 
              FROM material_templates 
              WHERE name ILIKE $1 OR REPLACE(name, ' ', '') ILIKE $2
                 OR COALESCE(code,'') ILIKE $1 OR COALESCE(category,'') ILIKE $1
              ORDER BY name ASC LIMIT 100`, [searchPattern, compactPattern])
          : await query(`SELECT id::text, name, COALESCE(code,'') as code, null as rate, null as unit, COALESCE(category,'') as category, image, 'Template' as type, null as description FROM material_templates ORDER BY name ASC LIMIT 100`);
        templatesRows = templatesRes.rows || [];

        // Query products table - only approved products with at least one approved config
        // JOIN with material_subcategories and material_categories to get the parent category
        const productsRes = hasQuery
          ? await query(`
              SELECT DISTINCT ON (p.name) p.id::text, p.name, null as code, null as rate,
              COALESCE(
                (SELECT sp.required_unit_type FROM step11_products sp WHERE (sp.product_id::text = p.id::text OR sp.product_name = p.name) AND sp.required_unit_type IS NOT NULL AND sp.required_unit_type != '' ORDER BY sp.updated_at DESC LIMIT 1),
                (SELECT sc.required_unit_type FROM product_step3_config sc WHERE (sc.product_id::text = p.id::text OR sc.product_name = p.name) AND sc.required_unit_type IS NOT NULL AND sc.required_unit_type != '' ORDER BY sc.updated_at DESC LIMIT 1),
                (SELECT pa.required_unit_type FROM product_approvals pa WHERE (pa.product_id::text = p.id::text OR pa.product_name = p.name) AND pa.required_unit_type IS NOT NULL AND pa.required_unit_type != '' AND pa.status = 'approved' ORDER BY pa.created_at DESC LIMIT 1)
              ) as unit,
              COALESCE(c.name, p.subcategory, '') as category, null as image, 'Product' as type,
              (SELECT pa.description FROM product_approvals pa WHERE pa.product_id = p.id AND pa.status = 'approved' ORDER BY pa.created_at DESC LIMIT 1) as description
              FROM products p 
              LEFT JOIN (
                SELECT DISTINCT ON (LOWER(TRIM(name))) name, category
                FROM material_subcategories
                ORDER BY LOWER(TRIM(name)), (CASE WHEN category = 'Demolishing' THEN 1 ELSE 0 END) ASC, created_at DESC
              ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name))
              LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
              WHERE (p.name ILIKE $1 OR REPLACE(p.name, ' ', '') ILIKE $2)
                AND EXISTS (
                  SELECT 1 FROM product_approvals pa WHERE pa.product_id = p.id AND pa.status = 'approved'
                )
              ORDER BY p.name ASC LIMIT 100`, [searchPattern, compactPattern])
          : await query(`
              SELECT DISTINCT ON (p.name) p.id::text, p.name, null as code, null as rate,
              COALESCE(
                (SELECT sp.required_unit_type FROM step11_products sp WHERE (sp.product_id::text = p.id::text OR sp.product_name = p.name) AND sp.required_unit_type IS NOT NULL AND sp.required_unit_type != '' ORDER BY sp.updated_at DESC LIMIT 1),
                (SELECT sc.required_unit_type FROM product_step3_config sc WHERE (sc.product_id::text = p.id::text OR sc.product_name = p.name) AND sc.required_unit_type IS NOT NULL AND sc.required_unit_type != '' ORDER BY sc.updated_at DESC LIMIT 1),
                (SELECT pa.required_unit_type FROM product_approvals pa WHERE (pa.product_id::text = p.id::text OR pa.product_name = p.name) AND pa.required_unit_type IS NOT NULL AND pa.required_unit_type != '' AND pa.status = 'approved' ORDER BY pa.created_at DESC LIMIT 1)
              ) as unit,
              COALESCE(c.name, p.subcategory, '') as category, null as image, 'Product' as type,
              (SELECT pa.description FROM product_approvals pa WHERE pa.product_id = p.id AND pa.status = 'approved' ORDER BY pa.created_at DESC LIMIT 1) as description
              FROM products p 
              LEFT JOIN (
                SELECT DISTINCT ON (LOWER(TRIM(name))) name, category
                FROM material_subcategories
                ORDER BY LOWER(TRIM(name)), (CASE WHEN category = 'Demolishing' THEN 1 ELSE 0 END) ASC, created_at DESC
              ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name))
              LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
              WHERE EXISTS (
                SELECT 1 FROM product_approvals pa WHERE pa.product_id = p.id AND pa.status = 'approved'
              )
              ORDER BY p.name ASC LIMIT 100`);
        productsRows = productsRes.rows || [];

        console.log(`[api/search] results: materials=${materialsRows.length}, templates=${templatesRows.length}, products=${productsRows.length}`);
      } catch (e) {
        console.error("[api/search] search query error:", e);
      }

      // Filter out archived/trashed products and materials (same logic as /api/products)
      const archivedProductIds = await archiveService.getArchivedItemIds('products');
      const trashedProductIds = await archiveService.getTrashedItemIds('products');
      const archivedMaterialIds = await archiveService.getArchivedItemIds('materials');
      const trashedMaterialIds = await archiveService.getTrashedItemIds('materials');

      const archivedProductsSet = new Set(archivedProductIds);
      const trashedProductsSet = new Set(trashedProductIds);
      const archivedMaterialsSet = new Set(archivedMaterialIds);
      const trashedMaterialsSet = new Set(trashedMaterialIds);

      const filteredProducts = productsRows.filter(
        (r: any) => !archivedProductsSet.has(r.id) && !trashedProductsSet.has(r.id)
      );
      const filteredMaterials = materialsRows.filter(
        (r: any) => !archivedMaterialsSet.has(r.id) && !trashedMaterialsSet.has(r.id)
      );

      console.log(`[api/search] after archive filter: products=${filteredProducts.length} (removed ${productsRows.length - filteredProducts.length} archived/trashed)`);
      const combined = [...filteredMaterials, ...templatesRows, ...filteredProducts];
      console.log(`[api/search] total: ${combined.length} results for "${q || '(all)'}"`);
      res.json({ materials: combined });
    } catch (err) {
      console.error("GET /api/materials/search error", err);
      res.status(500).json({ message: "Failed to search materials" });
    }
  });

  // GET /api/materials - list materials
  app.get("/api/materials", async (req, res) => {
    try {
      const { shop_id } = req.query;

      // Only return materials that are approved for public listing.
      // The archive/trash filter is done inside the SQL itself (NOT EXISTS on
      // archive_records) so we avoid 2 extra sequential DB round-trips that
      // the old code made via archiveService.getArchivedItemIds / getTrashedItemIds.
      let queryStr = `SELECT m.id, m.name, m.code, m.rate, m.shop_id, m.unit, m.category, 
                m.brandname as "brandName", m.modelnumber as "modelNumber", 
                m.subcategory, m.technicalspecification,
                m.product, m.dimensions, m.finishtype, m.metaltype,
                m.is_project_pricing, m.min_quantity, m.max_quantity, m.created_at, m.template_id,
                COALESCE(m.disabled, false) as disabled,
                s.name as shop_name, 
                mt.tax_code_type, mt.tax_code_value,
                mt.hsn_code as template_hsn_code, mt.sac_code as template_sac_code
         FROM materials m 
         LEFT JOIN shops s ON m.shop_id = s.id 
         LEFT JOIN material_templates mt ON m.template_id = mt.id 
         WHERE m.approved IS TRUE
           AND NOT EXISTS (
             SELECT 1 FROM archive_records ar
             WHERE ar.module = 'materials'
               AND ar.origin_id = m.id::text
               AND ar.status IN ('archived', 'trashed')
           )`;

      const params: any[] = [];

      // Disabled materials are hidden everywhere. Only the admin screens ask for
      // them (include_disabled=1) so they can be enabled again.
      if (req.query.include_disabled !== "1") {
        queryStr += ` AND COALESCE(m.disabled, false) = false`;
      }

      // Filter by shop if provided (for vendor-specific materials)
      if (shop_id) {
        queryStr += ` AND m.shop_id = $1`;
        params.push(shop_id);
      }

      queryStr += ` ORDER BY m.created_at DESC`;

      const result = await query(queryStr, params);

      // Cache for 60 s, serve stale for up to 5 min while revalidating —
      // materials change infrequently, so clients don't need to re-fetch on
      // every navigation. This makes repeat loads instant.
      res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      res.json({ materials: result.rows });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("/api/materials error", err);
      res.status(500).json({ message: "failed to list materials" });
    }
  });

  // GET /api/material-rate - fetch rate for a specific material template in a shop
  app.get("/api/material-rate", async (req, res) => {
    try {
      const { template_id, shop_id } = req.query;

      if (!template_id || !shop_id) {
        res.status(400).json({
          message: "template_id and shop_id are required",
        });
        return;
      }

      // First try to fetch from approved materials
      const materialResult = await query(
        `SELECT rate, unit, brandname, modelnumber, category, subcategory, product, technicalspecification, dimensions, finishtype, metaltype, image, created_at 
         FROM materials 
         WHERE template_id = $1 AND shop_id = $2 AND approved IS TRUE AND COALESCE(disabled, false) = false 
         LIMIT 1`,
        [template_id, shop_id],
      );

      if (materialResult.rows.length > 0) {
        res.json({
          found: true,
          source: "approved",
          material: materialResult.rows[0],
        });
        return;
      }

      // If no approved material found, try to fetch from material submissions
      const submissionResult = await query(
        `SELECT rate, unit, brandname, modelnumber, category, subcategory, product, technicalspecification, dimensions, finishtype, metaltype, image, submitted_at as created_at 
         FROM material_submissions 
         WHERE template_id = $1 AND shop_id = $2 
         ORDER BY submitted_at DESC 
         LIMIT 1`,
        [template_id, shop_id],
      );

      if (submissionResult.rows.length > 0) {
        res.json({
          found: true,
          source: "submitted",
          material: submissionResult.rows[0],
        });
        return;
      }

      // No rate found
      res.json({
        found: false,
        source: null,
        material: null,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("/api/material-rate error", err);
      res.status(500).json({ message: "failed to fetch material rate" });
    }
  });

  // POST /api/materials - create material (authenticated)
  app.post(
    "/api/materials",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        if (!req.user) {
          res
            .status(401)
            .json({ message: "Unauthorized: user not authenticated" });
          return;
        }

        const body = req.body || {};
        const id = randomUUID();
        // eslint-disable-next-line no-console
        console.log('[POST /api/materials] Incoming Body:', JSON.stringify(req.body, null, 2));

        const { attributes } = body;

        // Allow multiple casings
        const technicalspecification = body.technicalspecification || body.technicalSpecification || body.TechnicalSpecification || body["Technical Specification"] || null;
        const shop_id = (body.shopId === "" ? null : body.shopId) || (body.shop_id === "" ? null : body.shop_id) || null;

        // eslint-disable-next-line no-console
        console.log(
          `[POST /api/materials] extracted: name=${body.name}, shop_id=${shop_id}, technicalspecification=${technicalspecification}`,
        );

        const template_id = body.template_id || body.templateId || null;
        let hsnCode = body.hsn_code || body.hsnCode || null;
        let sacCode = body.sac_code || body.sacCode || null;

        if (template_id && (!hsnCode || !sacCode)) {
          try {
            const templateRes = await query("SELECT hsn_code, sac_code FROM material_templates WHERE id = $1", [template_id]);
            if (templateRes.rows.length > 0) {
              const t = templateRes.rows[0];
              if (!hsnCode) hsnCode = t.hsn_code;
              if (!sacCode) sacCode = t.sac_code;
            }
          } catch (e) { console.warn("[POST /api/materials] Could not fetch template for fallback codes", e); }
        }

        // Quantity-Based Project Pricing — optional min/max quantity range
        // saved with this material's Project Pricing rule. Validated only
        // when provided; existing/other materials that never set these are
        // unaffected.
        const minQuantityRaw = body.min_quantity ?? body.minQuantity;
        const maxQuantityRaw = body.max_quantity ?? body.maxQuantity;
        const quantityRangeError = validateQuantityRange(minQuantityRaw, maxQuantityRaw);
        if (quantityRangeError) {
          res.status(400).json({ message: quantityRangeError });
          return;
        }
        const minQuantity = parseSafeNumeric(minQuantityRaw);
        const maxQuantity = parseSafeNumeric(maxQuantityRaw);

        // Check for duplicate material within last 10 seconds with exact field matching
        const duplicateCheck = await query(
          `SELECT id FROM materials 
           WHERE name = $1 AND shop_id = $2 AND rate = $3 
           AND COALESCE(brandname, '') = COALESCE($4, '')
           AND COALESCE(modelnumber, '') = COALESCE($5, '')
           AND COALESCE(dimensions, '') = COALESCE($6, '')
           AND created_at > NOW() - INTERVAL '10 seconds'
           LIMIT 1`,
          [
            body.name || null,
            shop_id,
            parseSafeNumeric(body.rate) || 0,
            body.brandname || '',
            body.modelnumber || '',
            body.dimensions || ''
          ]
        );

        if (duplicateCheck.rows.length > 0) {
          console.log("[POST /api/materials] Blocking exact duplicate material detected within 10s window");
          res.status(409).json({ message: "Duplicate material detected. Please wait a moment." });
          return;
        }

        const result = await query(
          `INSERT INTO materials (id, template_id, name, code, rate, shop_id, unit, category, brandname, modelnumber, subcategory, product, technicalspecification, dimensions, finishtype, metaltype, image, attributes, master_material_id, hsn_code, sac_code, approved, is_project_pricing, created_at, min_quantity, max_quantity)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23, now(), $24, $25) RETURNING *`,
          [
            id,
            template_id,
            body.name || null,
            body.code || null,
            parseSafeNumeric(body.rate) || 0,
            shop_id,
            body.unit || null,
            body.category || body.Category || null,
            body.brandName || body.brandname || null,
            body.modelNumber || body.modelnumber || null,
            body.subCategory || body.subcategory || null,
            body.product || null,
            technicalspecification,
            body.dimensions || body.Dimensions || null,
            body.finishtype || body.finishType || body.FinishType || null,
            body.metaltype || body.metalType || body.MetalType || body.materialtype || body.materialType || null,
            body.image || null,
            JSON.stringify(attributes || {}),
            body.masterMaterialId || null,
            hsnCode,
            sacCode,
            true, // Default to true for admin-created materials
            body.isProjectPricing === true || body.is_project_pricing === true,
            minQuantity,
            maxQuantity,
          ],
        );

        if (!result.rows || result.rows.length === 0) {
          res
            .status(500)
            .json({ message: "failed to create material - no rows returned" });
          return;
        }

        // Material Approval History: admin-created materials are auto-approved,
        // so record the creator as the approver (best-effort, non-fatal).
        try {
          const creator = (req as any).user;
          if (creator?.id) {
            await query(
              "UPDATE materials SET approved_by = $2, approved_by_name = $3, approved_at = NOW() WHERE id = $1 AND approved_at IS NULL",
              [id, creator.id, creator.fullName || creator.username || null],
            );
          }
        } catch (trackErr) {
          console.warn("[POST /api/materials] could not record approval tracking (non-fatal)", (trackErr as any)?.message || trackErr);
        }

        res.status(201).json({ material: result.rows[0] });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("create material error", err);
        const errMessage = err instanceof Error ? err.message : String(err);
        res
          .status(500)
          .json({ message: "failed to create material", error: errMessage });
      }
    },
  );

  // GET /api/shops/:id
  app.get("/api/shops/:id", async (req, res) => {
    try {
      const id = req.params.id;
      const result = await query("SELECT * FROM shops WHERE id = $1", [id]);
      if (result.rowCount === 0)
        return res.status(404).json({ message: "not found" });
      res.json({ shop: shopForViewer(req, result.rows[0]) });
    } catch (err: unknown) {
      console.error(err as any);
      res.status(500).json({ message: "error" });
    }
  });

  // PUT /api/shops/:id
  app.put("/api/shops/:id", authMiddleware, async (req, res) => {
    try {
      const id = req.params.id;
      const body = req.body || {};
      console.log("PUT /api/shops/:id - Received body:", JSON.stringify(body, null, 2));
      console.log("PUT /api/shops/:id - Shop ID:", id);

      const fields: string[] = [];
      const vals: any[] = [];
      let idx = 1;

      // Map of request field names to database column names
      const fieldMapping: Record<string, string> = {
        "name": "name",
        "location": "location",
        "phoneCountryCode": "phoneCountryCode",
        "contactNumber": "contactNumber",
        "city": "city",
        "state": "state",
        "country": "country",
        "pincode": "pincode",
        "image": "image",
        "rating": "rating",
        "gstNo": "gstno",
        "vendorCategory": "vendor_category",
        "new_location": "new_location",
        "terms_and_conditions": "terms_and_conditions",
      };

      for (const k of Object.keys(fieldMapping)) {
        if (body[k] !== undefined) {
          let value = body[k];
          // Special handling for rating - ensure it's a number or null
          if (k === 'rating') {
            value = (typeof value === 'number' && !isNaN(value)) ? value : null;
          }
          fields.push(`${fieldMapping[k]} = $${idx++}`);
          vals.push(value);
        }
      }
      if (body.categories !== undefined) {
        let categoriesValue;
        try {
          categoriesValue = Array.isArray(body.categories) ? JSON.stringify(body.categories) : JSON.stringify([]);
        } catch (e) {
          console.log("PUT /api/shops/:id - Error stringifying categories:", e);
          categoriesValue = JSON.stringify([]);
        }
        fields.push(`categories = $${idx++}`);
        vals.push(categoriesValue);
      }

      console.log("PUT /api/shops/:id - Fields to update:", fields);
      console.log("PUT /api/shops/:id - Values:", vals);

      // A blank value is ignored so an edit can never silently unlink a vendor.
      const mayTag = canSeeVendorEmail(req) || (req as any).__permGranted;
      const vendorEmail = mayTag ? normalizeEmail(body.vendorEmail) : "";
      if (vendorEmail) {
        const problem = await vendorEmailProblem(vendorEmail, String(id));
        if (problem) return res.status(409).json({ message: problem });
      }

      if (fields.length === 0 && !vendorEmail)
        return res.status(400).json({ message: "no fields" });
      if (fields.length === 0) fields.push("name = name");
      vals.push(id);
      const q = `UPDATE shops SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
      console.log("PUT /api/shops/:id - SQL Query:", q);
      console.log("PUT /api/shops/:id - Final values array:", vals);

      const result = await query(q, vals);
      if (result.rowCount === 0) {
        console.log("PUT /api/shops/:id - No rows updated, shop not found");
        return res.status(404).json({ message: "Shop not found" });
      }
      console.log("PUT /api/shops/:id - Update successful, rows affected:", result.rowCount);
      if (vendorEmail) {
        await setShopVendorEmail(String(id), vendorEmail);
        result.rows[0].vendor_email = vendorEmail;
      }
      res.json({ shop: shopForViewer(req, result.rows[0]) });
    } catch (err: unknown) {
      console.error("PUT /api/shops/:id - Database error:", err);
      if (err instanceof Error) {
        console.error("PUT /api/shops/:id - Error message:", err.message);
        console.error("PUT /api/shops/:id - Error stack:", err.stack);
      }
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      res.status(500).json({ message: "Failed to update shop", error: errorMessage });
    }
  });

  // DELETE /api/shops/:id
  app.delete(
    "/api/shops/:id",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req, res) => {
      try {
        const id = req.params.id;
        // Fetch shop data before archiving
        const shopRes = await query("SELECT * FROM shops WHERE id = $1", [id]);
        if (shopRes.rows.length === 0) {
          return res.status(404).json({ message: "Shop not found" });
        }

        const archived = await archiveService.archiveItem('shops', id, shopRes.rows[0]);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        res.json({ message: "deleted" });
      } catch (err: unknown) {
        console.error(err as any);
        res.status(500).json({ message: "error" });
      }
    },
  );

  // Approve / reject shop
  app.post(
    "/api/shops/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req, res) => {
      try {
        const id = req.params.id;
        // ensure approved column exists


        const result = await query(
          "UPDATE shops SET approved = true, approval_reason = NULL WHERE id = $1 RETURNING *",
          [id],
        );
        if (result.rows[0]?.owner_id) {
          await settleVendorForShop(String(result.rows[0].owner_id), "approved");
        }
        res.json({ shop: result.rows[0] });
      } catch (err: unknown) {
        console.error(err as any);
        res.status(500).json({ message: "error" });
      }
    },
  );

  app.post(
    "/api/shops/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req, res) => {
      try {
        const id = req.params.id;
        // Delete associated materials first, then the shop itself
        await query("DELETE FROM materials WHERE shop_id = $1", [id]);
        const removed = await query("DELETE FROM shops WHERE id = $1 RETURNING owner_id", [id]);
        if (removed.rows[0]?.owner_id) {
          await settleVendorForShop(String(removed.rows[0].owner_id), "rejected");
        }
        res.json({ message: "Shop rejected and removed", id });
      } catch (err: unknown) {
        console.error(err as any);
        res.status(500).json({ message: "error" });
      }
    },
  );

  // MATERIAL endpoints: GET by id, PUT, DELETE, approve/reject
  app.get("/api/materials/:id", async (req, res) => {
    try {
      const id = req.params.id;
      const result = await query(
        `SELECT m.*, s.name as shop_name, 
                mt.tax_code_type, mt.tax_code_value,
                mt.hsn_code as template_hsn_code, mt.sac_code as template_sac_code,
                mt.image as template_image
         FROM materials m 
         LEFT JOIN shops s ON m.shop_id = s.id 
         LEFT JOIN material_templates mt ON m.template_id = mt.id 
         WHERE m.id = $1`,
        [id],
      );
      if (result.rowCount === 0)
        return res.status(404).json({ message: "not found" });
      const material = result.rows[0];
      // Fall back to the material template's image if this specific shop
      // material row doesn't have its own image set.
      if (!material.image && material.template_image) material.image = material.template_image;
      res.json({ material });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "error" });
    }
  });

  // GET /api/materials/:id/usage - BOM / BOQ lines that really use this material (read only)
  app.get("/api/materials/:id/usage", authMiddleware, async (req, res) => {
    try {
      const id = String(req.params.id);
      const result = await query(
        `SELECT i.id, i.table_data, i.created_at, v.type, v.version_number, v.status,
                COALESCE(p.name, v.project_name) AS project_name
           FROM boq_items i
           JOIN boq_versions v ON v.id = i.version_id
           JOIN boq_projects p ON p.id = i.project_id
          WHERE position($1 in i.table_data::text) > 0
            AND NOT EXISTS (
              SELECT 1 FROM archive_records ar
               WHERE ar.status IN ('archived', 'trashed')
                 AND ((ar.module = 'boq_items' AND ar.origin_id = i.id::text)
                   OR (ar.module = 'boq_versions' AND ar.origin_id = v.id::text)
                   OR (ar.module = 'boq_projects' AND ar.origin_id = p.id::text)))
          ORDER BY i.created_at DESC`,
        [`"${id}"`],
      );
      res.json({ usage: result.rows });
    } catch (err) {
      console.error("GET /api/materials/:id/usage error", err);
      res.status(500).json({ message: "failed to load material usage" });
    }
  });

  app.put("/api/materials/:id", authMiddleware, async (req, res) => {
    try {
      const id = req.params.id;
      const body = req.body || {};
      const fields: string[] = [];
      const vals: any[] = [];
      let idx = 1;
      for (const k of [
        "name",
        "code",
        "rate",
        "shop_id",
        "unit",
        "category",
        "brandname",
        "modelnumber",
        "subcategory",
        "subCategory",
        "product",
        "hsn_code",
        "hsnCode",
        "sac_code",
        "sacCode",
        "technicalspecification",
        "dimensions",
        "finishtype",
        "metaltype",
        "metalType",
        "materialtype",
        "materialType",
        "image",
        "template_id",
        "templateId",
        "is_project_pricing",
        "isProjectPricing",
        "min_quantity",
        "minQuantity",
        "max_quantity",
        "maxQuantity",
        "disabled",
      ]) {
        if (body[k] !== undefined) {
          let val = body[k];
          let dbFieldName = k;
          if (k === "templateId") dbFieldName = "template_id";
          if (k === "subCategory") dbFieldName = "subcategory";
          if (k === "metalType" || k === "materialtype" || k === "materialType") dbFieldName = "metaltype";
          if (k === "hsnCode") dbFieldName = "hsn_code";
          if (k === "sacCode") dbFieldName = "sac_code";
          if (k === "brandName") dbFieldName = "brandname";
          if (k === "modelNumber") dbFieldName = "modelnumber";
          if (k === "finishType") dbFieldName = "finishtype";
          if (k === "isProjectPricing") dbFieldName = "is_project_pricing";
          if (k === "minQuantity") dbFieldName = "min_quantity";
          if (k === "maxQuantity") dbFieldName = "max_quantity";

          if (dbFieldName === "shop_id" && val === "") val = null;
          if (dbFieldName === "rate") val = parseSafeNumeric(val);
          // Quantity-Based Project Pricing: these are optional/nullable —
          // an empty string means "clear the range", not "0".
          if (dbFieldName === "min_quantity" || dbFieldName === "max_quantity") {
            val = val === "" || val === null || val === undefined ? null : parseSafeNumeric(val);
          }
          fields.push(`${dbFieldName} = $${idx++}`);
          vals.push(val);
        }
      }
      if (body.attributes !== undefined) {
        fields.push(`attributes = $${idx++}`);
        vals.push(JSON.stringify(body.attributes));
      }
      if (fields.length === 0)
        return res.status(400).json({ message: "no fields" });

      // --- Fetch old material record before updating (for rate change detection,
      // and so a partial min/max quantity update can be validated against the
      // value already saved for the side the request didn't touch) ---
      let oldMaterial: any = null;
      try {
        const oldRes = await query(
          `SELECT m.*, s.name as shop_name FROM materials m LEFT JOIN shops s ON m.shop_id = s.id WHERE m.id = $1`,
          [id]
        );
        oldMaterial = oldRes.rows[0] || null;
      } catch (e) {
        console.warn("[PUT /api/materials/:id] Could not fetch old material for rate comparison:", e);
      }

      // Quantity-Based Project Pricing — validate the *effective* range
      // (new value if provided in this request, otherwise whatever is
      // already saved) so a partial update (e.g. only Max Quantity) can't
      // produce an invalid min > max range.
      {
        const minProvided = body.min_quantity ?? body.minQuantity;
        const maxProvided = body.max_quantity ?? body.maxQuantity;
        const effectiveMin = minProvided !== undefined ? minProvided : oldMaterial?.min_quantity;
        const effectiveMax = maxProvided !== undefined ? maxProvided : oldMaterial?.max_quantity;
        const quantityRangeError = validateQuantityRange(effectiveMin, effectiveMax);
        if (quantityRangeError) {
          return res.status(400).json({ message: quantityRangeError });
        }
      }

      vals.push(id);
      const q = `UPDATE materials SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
      console.log('[PUT /api/materials/:id] body:', body);
      console.log('[PUT /api/materials/:id] query:', q);
      console.log('[PUT /api/materials/:id] vals:', vals);
      const result = await query(q, vals);
      const updatedMaterial = result.rows[0];
      res.json({ material: updatedMaterial });

      // --- Send email notification if rate changed (fire-and-forget) ---
      const newRate = body.rate !== undefined ? parseSafeNumeric(body.rate) : null;
      const oldRate = oldMaterial ? parseFloat(String(oldMaterial.rate)) : null;
      const rateActuallyChanged = newRate !== null && oldRate !== null && Math.abs(newRate - oldRate) > 0.001;

      if (rateActuallyChanged && updatedMaterial) {
        (async () => {
          try {
            // Get all admin user emails (username is used as email in this system)
            const adminRes = await query(
              `SELECT username FROM users WHERE role IN ('admin', 'software_team') AND approved = 'approved'`
            );
            const adminEmails: string[] = adminRes.rows
              .map((r: any) => r.username)
              .filter((email: string) => email && email.includes("@"));

            // Also include ADMIN_EMAIL env var if set
            const envAdminEmail = process.env.ADMIN_EMAIL;
            if (envAdminEmail && !adminEmails.includes(envAdminEmail)) {
              adminEmails.push(envAdminEmail);
            }

            if (adminEmails.length > 0) {
              const user = (req as any).user;
              await sendMaterialRateChangeEmail(adminEmails, {
                materialName: updatedMaterial.name || oldMaterial?.name || "Unknown Material",
                materialCode: updatedMaterial.code || oldMaterial?.code,
                category: updatedMaterial.category || oldMaterial?.category,
                oldRate: oldRate!,
                newRate: newRate!,
                changedBy: user?.username || "Unknown User",
                changedByRole: user?.role,
                shopName: updatedMaterial.shop_name || oldMaterial?.shop_name,
                materialId: id,
              });
            } else {
              console.warn("[EMAIL] No valid admin emails found for rate change notification. Set ADMIN_EMAIL in .env or ensure admin usernames are email addresses.");
            }
          } catch (emailErr) {
            console.error("[EMAIL] Failed to send material rate change notification:", emailErr);
          }
        })();
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "error" });
    }
  });

  app.delete(
    "/api/materials/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req, res) => {
      try {
        const id = req.params.id;

        // Look up the material first to find template_id and shop_id
        const matResult = await query("SELECT * FROM materials WHERE id = $1", [id]);
        const mat = matResult.rows[0];

        if (!mat) {
          return res.status(404).json({ message: "Material not found" });
        }

        // Archive the material instead of deleting
        const archived = await archiveService.archiveItem('materials', id, mat);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        res.json({ message: "deleted" });
      } catch (err) {
        console.error(err);
        res.status(500).json({ message: "error" });
      }
    },
  );

  app.post(
    "/api/materials/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req, res) => {
      try {
        const id = req.params.id;


        const result = await query(
          "UPDATE materials SET approved = true, approval_reason = NULL WHERE id = $1 RETURNING *",
          [id],
        );
        // Material Approval History: record who/when (best-effort, after the
        // approval itself; never affects the response).
        try {
          const approver = (req as any).user;
          await query(
            "UPDATE materials SET approved_by = $2, approved_by_name = $3, approved_at = NOW() WHERE id = $1",
            [id, approver?.id ?? null, approver?.fullName || approver?.username || null],
          );
        } catch (trackErr) {
          console.warn("[materials approve] could not record approval tracking (non-fatal)", (trackErr as any)?.message || trackErr);
        }
        res.json({ material: result.rows[0] });
      } catch (err) {
        console.error(err);
        res.status(500).json({ message: "error" });
      }
    },
  );

  app.post(
    "/api/materials/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        const reason = req.body?.reason || null;


        const result = await query(
          "UPDATE materials SET approved = false, approval_reason = $2 WHERE id = $1 RETURNING *",
          [id, reason],
        );
        res.json({ material: result.rows[0] });
      } catch (err) {
        console.error(err);
        res.status(500).json({ message: "error" });
      }
    },
  );


  app.get("/api/shops-pending-approval", async (req, res) => {
    try {
      const result = await query(
        `SELECT * FROM shops s WHERE s.approved IS NOT TRUE
           AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = s.owner_id::text AND u.approved = 'rejected')
         ORDER BY s.created_at DESC`,
      );
      const requests = result.rows.map((r: any) => ({
        id: r.id,
        status: "pending",
        shop: shopForViewer(req, r),
      }));
      res.json({ shops: requests });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("/api/shops-pending-approval error", err);
      res.status(500).json({ message: "failed to list pending shops" });
    }
  });

  // ====== VENDOR CATEGORIES ROUTES ======

  // GET /api/vendor-categories - List all vendor categories
  app.get("/api/vendor-categories", async (_req, res) => {
    try {
      const result = await query(
        "SELECT * FROM vendor_categories ORDER BY name ASC",
      );
      res.json({ categories: result.rows });
    } catch (err) {
      console.error("/api/vendor-categories GET error", err);
      res.status(500).json({ message: "failed to list vendor categories" });
    }
  });

  // POST /api/vendor-categories - Create a new vendor category
  app.post(
    "/api/vendor-categories",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const { name, description } = req.body;

        if (!name || !name.trim()) {
          res.status(400).json({ message: "Name is required" });
          return;
        }

        // Case-insensitive check before insert
        const existing = await query(
          "SELECT id FROM vendor_categories WHERE LOWER(name) = LOWER($1)",
          [name.trim()],
        );

        if (existing.rows.length > 0) {
          res.status(409).json({ message: "VENDOR CATEGORY ALREADY EXISTS" });
          return;
        }

        const result = await query(
          `INSERT INTO vendor_categories (name, description, created_at, updated_at) 
           VALUES ($1, $2, NOW(), NOW()) 
           RETURNING *`,
          [name.trim(), description || null],
        );

        res.status(201).json({ category: result.rows[0] });
      } catch (err: any) {
        console.error("/api/vendor-categories POST error", err);
        if (err.code === "23505") {
          // Unique constraint violation
          res.status(409).json({ message: "VENDOR CATEGORY ALREADY EXISTS" });
        } else {
          res.status(500).json({ message: "failed to create vendor category" });
        }
      }
    },
  );

  // PUT /api/vendor-categories/:id - Update a vendor category
  app.put(
    "/api/vendor-categories/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        const { name, description } = req.body;

        const fields: string[] = [];
        const vals: any[] = [];
        let idx = 1;

        if (name !== undefined && name.trim()) {
          fields.push(`name = $${idx++}`);
          vals.push(name.trim());
        }

        if (description !== undefined) {
          fields.push(`description = $${idx++}`);
          vals.push(description);
        }

        if (fields.length === 0) {
          res.status(400).json({ message: "No fields to update" });
          return;
        }

        fields.push(`updated_at = $${idx++}`);
        vals.push(new Date());
        vals.push(id);

        const q = `UPDATE vendor_categories SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
        const result = await query(q, vals);

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Vendor category not found" });
          return;
        }

        res.json({ category: result.rows[0] });
      } catch (err: any) {
        console.error("/api/vendor-categories PUT error", err);
        if (err.code === "23505") {
          res.status(409).json({ message: "Vendor category name already exists" });
        } else {
          res.status(500).json({ message: "failed to update vendor category" });
        }
      }
    },
  );

  // DELETE /api/vendor-categories/:id - Delete a vendor category
  app.delete(
    "/api/vendor-categories/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;

        const result = await query(
          "DELETE FROM vendor_categories WHERE id = $1 RETURNING id",
          [id],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Vendor category not found" });
          return;
        }

        res.json({ message: "Vendor category deleted successfully" });
      } catch (err: any) {
        console.error("/api/vendor-categories DELETE error", err);
        res.status(500).json({ message: "failed to delete vendor category" });
      }
    },
  );

  // ====== MATERIAL TEMPLATES ROUTES (Admin/Software Team only) ======

  // GET /api/material-templates - List all material templates
  app.get("/api/material-templates", async (req, res) => {
    try {
      // ?lite=1 skips the heavy "image" column (often a base64 data URL per row).
      // Pages that only list templates use it so the response stays small and fast.
      let cols = "*";
      if (String(req.query.lite || "") === "1") {
        if (!(globalThis as any).__tplLiteCols) {
          const c = await query(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'material_templates' AND column_name <> 'image' ORDER BY ordinal_position",
          );
          (globalThis as any).__tplLiteCols = c.rows.length
            ? c.rows.map((r: any) => `"${r.column_name}"`).join(", ")
            : "*";
        }
        cols = (globalThis as any).__tplLiteCols;
      }
      const result = await query(
        `SELECT ${cols} FROM material_templates ORDER BY created_at DESC`,
      );
      res.json({ templates: result.rows });
    } catch (err) {
      console.error("/api/material-templates error", err);
      res.status(500).json({ message: "failed to list material templates" });
    }
  });

  // POST /api/material-templates - Create a new material template
  app.post(
    "/api/material-templates",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team"], "create_item"),
    async (req: Request, res: Response) => {
      try {
        const { name, code, category, subcategory, vendorCategory, taxCodeType, taxCodeValue, hsnCode, sacCode, hsn_code, sac_code, technicalspecification, technicalSpecification, image, metaltype, metalType, brandname, brandName, dimensions, Dimensions, finishtype, finishType } = req.body;

        if (!name || !name.trim()) {
          res.status(400).json({ message: "Template name is required" });
          return;
        }

        if (!code || !code.trim()) {
          res.status(400).json({ message: "Template code is required" });
          return;
        }

        const id = randomUUID();
        const result = await query(
          `INSERT INTO material_templates (id, name, code, category, subcategory, vendor_category, tax_code_type, tax_code_value, hsn_code, sac_code, technicalspecification, image, metaltype, brandname, dimensions, finishtype, created_at, updated_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW(), NOW()) 
         RETURNING *`,
          [id, name.trim(), code.trim(), category || null, subcategory || null, vendorCategory || null, taxCodeType || null, taxCodeValue || null, hsnCode || hsn_code || null, sacCode || sac_code || null, technicalSpecification || technicalspecification || null, image || null, metalType || metaltype || null, brandName || brandname || null, Dimensions || dimensions || null, finishType || finishtype || null],
        );

        res.status(201).json({ template: result.rows[0] });
      } catch (err) {
        console.error("/api/material-templates POST error", err);
        res.status(500).json({ message: "failed to create material template" });
      }
    },
  );

  // PUT /api/material-templates/:id - Update a material template
  app.put(
    "/api/material-templates/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team"], "create_item"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        console.log('[PUT /api/material-templates/:id] user:', (req as any).user);
        console.log('[PUT /api/material-templates/:id] params.id:', req.params.id);
        console.log('[PUT /api/material-templates/:id] body:', { ...req.body, image: req.body.image ? "present" : "absent" });
        const { name, code, category, subcategory, vendorCategory, taxCodeType, taxCodeValue, hsnCode, sacCode, hsn_code, sac_code, technicalspecification, technicalSpecification, vendor_category, tax_code_type, tax_code_value, image, metaltype, metalType, brandname, brandName, dimensions, Dimensions, finishtype, finishType } = req.body;

        // Only update fields that are provided
        const fields: string[] = [];
        const vals: any[] = [];
        let idx = 1;

        if (name !== undefined) {
          fields.push(`name = $${idx++}`);
          vals.push(name?.trim() || null);
        }
        if (code !== undefined) {
          fields.push(`code = $${idx++}`);
          vals.push(code?.trim() || null);
        }
        if (category !== undefined) {
          fields.push(`category = $${idx++}`);
          vals.push(category || null);
        }
        if (subcategory !== undefined) {
          fields.push(`subcategory = $${idx++}`);
          vals.push(subcategory || null);
        }
        if (vendorCategory !== undefined || vendor_category !== undefined) {
          fields.push(`vendor_category = $${idx++}`);
          vals.push((vendorCategory !== undefined ? vendorCategory : vendor_category) || null);
        }
        if (taxCodeType !== undefined || tax_code_type !== undefined) {
          fields.push(`tax_code_type = $${idx++}`);
          vals.push((taxCodeType !== undefined ? taxCodeType : tax_code_type) || null);
        }
        if (taxCodeValue !== undefined || tax_code_value !== undefined) {
          fields.push(`tax_code_value = $${idx++}`);
          vals.push((taxCodeValue !== undefined ? taxCodeValue : tax_code_value) || null);
        }
        if (technicalspecification !== undefined || technicalSpecification !== undefined) {
          fields.push(`technicalspecification = $${idx++}`);
          vals.push((technicalSpecification !== undefined ? technicalSpecification : technicalspecification) || null);
        }
        if (hsnCode !== undefined || hsn_code !== undefined) {
          fields.push(`hsn_code = $${idx++}`);
          vals.push(hsnCode || hsn_code || null);
        }
        if (sacCode !== undefined || sac_code !== undefined) {
          fields.push(`sac_code = $${idx++}`);
          vals.push(sacCode || sac_code || null);
        }
        if (image !== undefined) {
          fields.push(`image = $${idx++}`);
          vals.push(image || null);
        }
        if (metaltype !== undefined || metalType !== undefined) {
          fields.push(`metaltype = $${idx++}`);
          vals.push((metalType !== undefined ? metalType : metaltype) || null);
        }
        if (brandname !== undefined || brandName !== undefined) {
          fields.push(`brandname = $${idx++}`);
          vals.push((brandName !== undefined ? brandName : brandname) || null);
        }
        if (dimensions !== undefined || Dimensions !== undefined) {
          fields.push(`dimensions = $${idx++}`);
          vals.push((Dimensions !== undefined ? Dimensions : dimensions) || null);
        }
        if (finishtype !== undefined || finishType !== undefined) {
          fields.push(`finishtype = $${idx++}`);
          vals.push((finishType !== undefined ? finishType : finishtype) || null);
        }

        if (fields.length === 0) {
          res.status(400).json({ message: "No fields to update" });
          return;
        }

        fields.push(`updated_at = $${idx++}`);
        vals.push(new Date());
        vals.push(id);

        const q = `UPDATE material_templates SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
        console.log('[material-templates PUT] query:', q, 'vals:', vals);
        const result = await query(q, vals);

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Template not found" });
          return;
        }

        // Cascade name/code/category/subcategory changes to linked materials
        const updated = result.rows[0];
        try {
          const cascadeFields: string[] = [];
          const cascadeVals: any[] = [];
          let ci = 1;

          if (updated.name) { cascadeFields.push(`name = $${ci++}`); cascadeVals.push(updated.name); }
          if (updated.code) { cascadeFields.push(`code = $${ci++}`); cascadeVals.push(updated.code); }
          if (updated.category !== undefined) { cascadeFields.push(`category = $${ci++}`); cascadeVals.push(updated.category); }
          if (updated.subcategory !== undefined) { cascadeFields.push(`subcategory = $${ci++}`); cascadeVals.push(updated.subcategory); }
          if (updated.technicalspecification !== undefined) { cascadeFields.push(`technicalspecification = $${ci++}`); cascadeVals.push(updated.technicalspecification); }


          if (cascadeFields.length > 0) {
            cascadeVals.push(id);
            const cascadeQ = `UPDATE materials SET ${cascadeFields.join(", ")} WHERE template_id = $${ci}`;
            const cascadeRes = await query(cascadeQ, cascadeVals);
            console.log(`[material-templates PUT] Cascaded updates to ${cascadeRes.rowCount} linked materials`);
          }
        } catch (cascadeErr) {
          console.warn("[material-templates PUT] Cascade to materials failed (non-fatal):", cascadeErr);
        }

        res.json({ template: result.rows[0] });
      } catch (err) {
        console.error("/api/material-templates PUT error", err);
        res.status(500).json({ message: "failed to update material template" });
      }
    },
  );

  // GET /api/material-templates/usage - Get IDs of templates currently in use
  app.get("/api/material-templates/usage", async (_req, res) => {
    try {
      // Check materials table
      const mats = await query("SELECT DISTINCT template_id FROM materials WHERE template_id IS NOT NULL");
      // Check submissions table
      const subs = await query("SELECT DISTINCT template_id FROM material_submissions WHERE template_id IS NOT NULL");
      // Check boq_items table (parsing material_ from estimator field)
      const boqs = await query("SELECT DISTINCT SUBSTRING(estimator FROM 10) as template_id FROM boq_items WHERE estimator LIKE 'material_%'");

      const usedIds = new Set([
        ...mats.rows.map(r => r.template_id),
        ...subs.rows.map(r => r.template_id),
        ...boqs.rows.map(r => r.template_id)
      ]);

      res.json({ usedIds: Array.from(usedIds) });
    } catch (err) {
      console.error("/api/material-templates/usage error", err);
      res.status(500).json({ message: "failed to fetch usage summary" });
    }
  });

  // GET /api/material-templates/:id/impact - Get impact info before deleting a template
  app.get(
    "/api/material-templates/:id/impact",
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;

        // Get template details
        const tplRes = await query("SELECT name, code FROM material_templates WHERE id = $1", [id]);
        if (tplRes.rows.length === 0) {
          res.status(404).json({ message: "Template not found" });
          return;
        }
        const tpl = tplRes.rows[0];

        // Get linked materials (by template_id)
        const linkedMats = await query(
          `SELECT m.id, m.name, m.code, m.rate, m.unit, m.shop_id, s.name as shop_name
           FROM materials m
           LEFT JOIN shops s ON m.shop_id = s.id
           WHERE m.template_id = $1
           ORDER BY s.name, m.name`,
          [id],
        );

        // Get orphaned materials (template_id IS NULL but matching name/code)
        const orphanMats = await query(
          `SELECT m.id, m.name, m.code, m.rate, m.unit, m.shop_id, s.name as shop_name
           FROM materials m
           LEFT JOIN shops s ON m.shop_id = s.id
           WHERE m.template_id IS NULL AND (m.name = $1 OR m.code = $2)
           ORDER BY s.name, m.name`,
          [tpl.name, tpl.code],
        );

        // Get material submissions
        const subs = await query(
          `SELECT ms.id, ms.rate, ms.unit, ms.shop_id, s.name as shop_name
           FROM material_submissions ms
           LEFT JOIN shops s ON ms.shop_id = s.id
           WHERE ms.template_id = $1
           ORDER BY s.name`,
          [id],
        );

        res.json({
          template: tpl,
          linkedMaterials: linkedMats.rows,
          orphanedMaterials: orphanMats.rows,
          submissions: subs.rows,
          totalAffected: linkedMats.rows.length + orphanMats.rows.length + subs.rows.length,
        });
      } catch (err) {
        console.error("/api/material-templates/:id/impact error", err);
        res.status(500).json({ message: "Failed to fetch impact" });
      }
    },
  );

  // DELETE /api/material-templates/:id - Delete a material template
  app.delete(
    "/api/material-templates/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team"], "create_item"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        console.log(
          "[DELETE /material-templates/:id] Attempting to delete template:",
          id,
        );

        // First, check if template exists
        const checkResult = await query(
          "SELECT id FROM material_templates WHERE id = $1",
          [id],
        );
        console.log("[DELETE] Template exists?", checkResult.rows.length > 0);

        if (checkResult.rows.length === 0) {
          console.log("[DELETE] Template not found");
          res.status(404).json({ message: "Template not found" });
          return;
        }

        // Perform dependent deletes inside a transaction to avoid FK violations
        console.log(
          "[DELETE] Beginning transaction to remove dependent rows for template_id =",
          id,
        );
        await query("BEGIN");
        try {
          // Remove any material_submissions that reference this template
          console.log(
            "[DELETE] Deleting material_submissions with template_id =",
            id,
          );
          const subsRes = await query(
            "DELETE FROM material_submissions WHERE template_id = $1",
            [id],
          );
          console.log(
            "[DELETE] Deleted material_submissions:",
            subsRes.rowCount,
          );

          // Before deleting the template, identify any orphaned materials 
          // (template_id is null) that match this template's name/code
          const templateResult = await query("SELECT name, code FROM material_templates WHERE id = $1", [id]);
          const tpl = templateResult.rows[0];

          if (tpl) {
            console.log("[DELETE] Cleaning up orphaned materials for:", tpl.name, tpl.code);
            const orphanRes = await query(
              "DELETE FROM materials WHERE template_id IS NULL AND (name = $1 OR code = $2)",
              [tpl.name, tpl.code]
            );
            console.log("[DELETE] Deleted orphaned materials:", orphanRes.rowCount);
          }

          // Also delete any materials that reference this template
          console.log("[DELETE] Deleting materials with template_id =", id);
          const matsResult = await query(
            "DELETE FROM materials WHERE template_id = $1",
            [id],
          );
          console.log("[DELETE] Deleted materials:", matsResult.rowCount);

          // Delete the template itself
          console.log("[DELETE] Deleting material_template with id =", id);
          const result = await query(
            "DELETE FROM material_templates WHERE id = $1 RETURNING id",
            [id],
          );
          console.log(
            "[DELETE] Delete result rows:",
            result.rows.length,
            "rowCount:",
            result.rowCount,
          );

          await query("COMMIT");

          if (result.rows.length === 0) {
            console.log("[DELETE] No rows deleted");
            res.status(404).json({ message: "Template not found" });
            return;
          }

          console.log(
            "[DELETE] Successfully deleted template and dependents:",
            id,
          );
          res.json({ message: "Template deleted successfully" });
          return;
        } catch (innerErr) {
          console.error("[DELETE] Transaction failed, rolling back", innerErr);
          try {
            await query("ROLLBACK");
          } catch (rbErr) {
            console.error("ROLLBACK failed", rbErr);
          }
          throw innerErr;
        }

        if (checkResult.rows.length === 0) {
          console.log("[DELETE] No rows deleted");
          res.status(404).json({ message: "Template not found" });
          return;
        }

        console.log("[DELETE] Successfully deleted template:", id);
        res.json({ message: "Template deleted successfully" });
      } catch (err) {
        console.error("/api/material-templates DELETE error", err);
        res.status(500).json({
          message: "failed to delete material template",
          error: String(err),
        });
      }
    },
  );

  // GET /api/material-categories - List categories created by admin/software_team/purchase_team
  app.get("/api/material-categories", async (_req, res) => {
    try {
      // Return all categories (including seeded ones)
      const result = await query(`
        SELECT DISTINCT name FROM material_categories
        ORDER BY name ASC
      `);
      const categories = result.rows.map((row) => row.name).filter(Boolean);
      res.json({ categories });
    } catch (err) {
      console.error("/api/material-categories error", err);
      res.status(500).json({ message: "failed to list categories" });
    }
  });

  // POST /api/bulk-materials - Bulk upload material rows (admin / software_team / purchase_team)
  app.post(
    "/api/bulk-materials",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team"], "create_item"),
    async (req: Request, res: Response) => {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];

      if (rows.length === 0) {
        res.status(400).json({ message: "No rows provided" });
        return;
      }

      const createdTemplates: any[] = [];
      const createdSubmissions: any[] = [];
      const skipped: any[] = [];
      const errors: any[] = [];

      try {
        await query("BEGIN");
        // eslint-disable-next-line no-console
        console.log(`[POST /api/bulk-materials] Processing ${rows.length} rows`);

        for (let i = 0; i < rows.length; i++) {
          const raw = rows[i] || {};
          const name = (raw.name || raw.Name || "").toString().trim();
          const code = (raw.code || raw.Code || raw.item_code || "").toString().trim();
          const category = (raw.category || raw.Category || "").toString().trim() || null;
          const subcategory = (raw.subcategory || raw.Subcategory || "").toString().trim() || null;
          const unit = (raw.unit || raw.Unit || "").toString().trim() || null;
          const rate = parseSafeNumeric(raw.rate);
          const vendor_category = (raw.vendor_category || raw.vendorCategory || null) || null;
          let tax_code_type = (raw.tax_code_type || raw.taxCodeType || null) || null;

          if (tax_code_type) {
            const t = String(tax_code_type).toLowerCase().trim();
            if (t.includes("hsn")) tax_code_type = "hsn";
            else if (t.includes("sac")) tax_code_type = "sac";
            else if (t.includes("gst")) tax_code_type = "hsn";
            else tax_code_type = null;
          }
          const tax_code_value = (raw.tax_code_value || raw.taxCodeValue || null) || null;
          const technicalspecification = (raw.technicalspecification || raw.technicalSpecification || raw.TechnicalSpecification || raw["Technical Specification"] || null) || null;
          const shop_name = (raw.shop_name || raw.ShopName || raw.shopName || raw["Shop Name"] || "").toString().trim();

          if (!name) {
            skipped.push({ row: i, reason: "missing name" });
            continue;
          }

          let shop_id = null;
          if (shop_name) {
            const shopRes = await query(`SELECT id FROM shops WHERE LOWER(name) = LOWER($1) LIMIT 1`, [shop_name]);
            if (shopRes.rows.length > 0) {
              shop_id = shopRes.rows[0].id;
            } else {
              errors.push({ row: i, error: `Shop "${shop_name}" not found in database.` });
              continue;
            }
          } else {
            errors.push({ row: i, error: "Shop name is required for bulk upload." });
            continue;
          }

          // Ensure category and subcategory exist in their own lookup tables
          if (category) {
            try {
              const catExists = await query('SELECT id FROM material_categories WHERE LOWER(name) = LOWER($1) LIMIT 1', [category]);
              if (catExists.rows.length === 0) {
                await query('INSERT INTO material_categories (id, name, created_at) VALUES ($1, $2, NOW())', [randomUUID(), category]);
              }
            } catch (catErr) {
              console.warn(`[Bulk Upload] Failed to ensure category "${category}":`, catErr);
            }
          }

          if (category && subcategory) {
            try {
              const subExists = await query('SELECT id FROM material_subcategories WHERE LOWER(name) = LOWER($1) AND LOWER(category) = LOWER($2) LIMIT 1', [subcategory, category]);
              if (subExists.rows.length === 0) {
                await query('INSERT INTO material_subcategories (id, name, category, created_at) VALUES ($1, $2, $3, NOW())', [randomUUID(), subcategory, category]);
              }
            } catch (subErr) {
              console.warn(`[Bulk Upload] Failed to ensure subcategory "${subcategory}" for category "${category}":`, subErr);
            }
          }

          // Ensure or create material_template
          let templateId: string | null = null;
          try {
            if (code) {
              const existing = await query(`SELECT id FROM material_templates WHERE code = $1 LIMIT 1`, [code]);
              if (existing.rows.length > 0) templateId = existing.rows[0].id;
            }
            if (!templateId) {
              const byName = await query(`SELECT id FROM material_templates WHERE name = $1 LIMIT 1`, [name]);
              if (byName.rows.length > 0) templateId = byName.rows[0].id;
            }

            if (!templateId) {
              const tId = randomUUID();
              const tCode = code || `ITM-${tId.slice(0, 8)}`;
              const tpl = await query(
                `INSERT INTO material_templates (id, name, code, category, subcategory, vendor_category, tax_code_type, tax_code_value, hsn_code, sac_code, technicalspecification, brandname, created_at, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW()) RETURNING *`,
                [tId, name, tCode, category, subcategory, vendor_category, tax_code_type, tax_code_value, raw.hsn_code || raw.hsnCode || null, raw.sac_code || raw.sacCode || null, technicalspecification, raw.brandname || raw.brandName || null],
              );
              templateId = tpl.rows[0].id;
              createdTemplates.push(tpl.rows[0]);
            }
          } catch (tplErr) {
            errors.push({ row: i, error: `Template error: ${String(tplErr)}` });
            continue;
          }

          // Create Material Submission instead of direct material
          try {
            const msId = randomUUID();
            const submission = await query(
              `INSERT INTO material_submissions (id, template_id, shop_id, rate, unit, brandname, modelnumber, subcategory, category, product, technicalspecification, dimensions, finishtype, metaltype, hsn_code, sac_code, submitted_by, submitted_at, approved)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW(), NULL)
               RETURNING *`,
              [
                msId,
                templateId,
                shop_id,
                rate,
                unit,
                raw.brandname || raw.brandName || null,
                raw.modelnumber || raw.modelNumber || null,
                subcategory,
                category,
                raw.product || null,
                technicalspecification,
                raw.dimensions || null,
                raw.finishtype || raw.finish || null,
                raw.metaltype || raw.metalType || null,
                raw.hsn_code || raw.hsnCode || null,
                raw.sac_code || raw.sacCode || null,
                (req as any).user?.id
              ],
            );
            createdSubmissions.push(submission.rows[0]);
          } catch (msErr) {
            errors.push({ row: i, error: `Submission error: ${String(msErr)}` });
            continue;
          }
        }

        await query("COMMIT");

        res.json({
          message: "Bulk upload submitted for approval",
          createdTemplatesCount: createdTemplates.length,
          createdSubmissionsCount: createdSubmissions.length,
          skipped,
          errors,
        });
      } catch (err) {
        try { await query("ROLLBACK"); } catch (rbErr) { console.error("rollback failed", rbErr); }
        console.error("/api/bulk-materials error", err);
        res.status(500).json({ message: "bulk upload failed", error: String(err) });
      }
    },
  );

  // POST /api/bulk-shops - Bulk upload shop rows (admin / software_team / purchase_team)
  app.post(
    "/api/bulk-shops",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team"], "create_item"),
    async (req: Request, res: Response) => {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];

      if (rows.length === 0) {
        res.status(400).json({ message: "No rows provided" });
        return;
      }

      const createdShops: any[] = [];
      const skipped: any[] = [];
      const errors: any[] = [];

      try {
        await query("BEGIN");
        // eslint-disable-next-line no-console
        console.log(`[POST /api/bulk-shops] Processing ${rows.length} rows`);

        for (let i = 0; i < rows.length; i++) {
          const raw = rows[i] || {};
          const name = (raw.name || raw.Name || "").toString().trim();
          const location = (raw.location || raw.Location || "").toString().trim() || null;
          const city = (raw.city || raw.City || "").toString().trim() || null;
          const phoneCountryCode = (raw.phoneCountryCode || raw.phone_country_code || "").toString().trim() || "+91";
          const contactNumber = (raw.contactNumber || raw.contact_number || raw.Phone || "").toString().trim() || null;
          const state = (raw.state || raw.State || "").toString().trim() || null;
          const country = (raw.country || raw.Country || "").toString().trim() || "India";
          const pincode = (raw.pincode || raw.Pincode || raw.Zipcode || "").toString().trim() || null;
          const gstNo = (raw.gstNo || raw.gst_no || raw.gstno || raw.GST || "").toString().trim() || null;
          const vendorCategory = (raw.vendorCategory || raw.vendor_category || "").toString().trim() || null;

          if (!name) {
            skipped.push({ row: i, reason: "missing name" });
            continue;
          }

          if (!city) {
            skipped.push({ row: i, reason: "missing city" });
            continue;
          }

          try {
            const id = randomUUID();
            const result = await query(
              `INSERT INTO shops (id, name, location, phonecountrycode, contactnumber, city, state, country, pincode, gstno, vendor_category, owner_id, approved, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now()) RETURNING *`,
              [
                id,
                name,
                location,
                phoneCountryCode,
                contactNumber,
                city,
                state,
                country,
                pincode,
                gstNo,
                vendorCategory,
                (req as any).user.id,
                false, // Bulk uploaded shops go through approval flow
              ],
            );
            createdShops.push(result.rows[0]);
          } catch (insertErr) {
            errors.push({ row: i, error: `Insert error: ${String(insertErr)}` });
            continue;
          }
        }

        await query("COMMIT");

        res.json({
          message: "Bulk shops uploaded successfully",
          createdShopsCount: createdShops.length,
          skipped,
          errors,
        });
      } catch (err) {
        try { await query("ROLLBACK"); } catch (rbErr) { console.error("rollback failed", rbErr); }
        console.error("/api/bulk-shops error", err);
        res.status(500).json({ message: "bulk shop upload failed", error: String(err) });
      }
    },
  );

  // GET /api/material-subcategories/:category - List subcategories created by admin/software_team/purchase_team
  app.get(
    "/api/material-subcategories/:category",
    async (req: Request, res: Response) => {
      try {
        const { category } = req.params;
        // Return all subcategories for a category (including seeded ones)
        const result = await query(
          `
        SELECT id, name FROM material_subcategories 
        WHERE category = $1
        ORDER BY name ASC
      `,
          [category],
        );

        const archivedIds = await archiveService.getArchivedItemIds('subcategories');
        const trashedIds = await archiveService.getTrashedItemIds('subcategories');
        const subcategories = result.rows
          .filter(r => !archivedIds.includes(r.id) && !trashedIds.includes(r.id))
          .map((row) => row.name)
          .filter(Boolean);
        res.json({ subcategories });
      } catch (err) {
        console.error("/api/material-subcategories error", err);
        res.status(500).json({ message: "failed to list subcategories" });
      }
    },
  );

  // POST /api/categories - Create a new category (Admin/Software Team/Purchase Team/Pre Sales)
  app.post(
    "/api/categories",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { name } = req.body;

        if (!name || !name.trim()) {
          res.status(400).json({ message: "Category name is required" });
          return;
        }

        const id = randomUUID();
        const userId = (req as any).user?.id;
        const result = await query(
          `INSERT INTO material_categories (id, name, created_by) 
         VALUES ($1, $2, $3) 
         RETURNING *`,
          [id, name.trim(), userId || null],
        );

        res.status(201).json({ category: result.rows[0] });
      } catch (err: any) {
        console.error("/api/categories error", err as any);
        if (err.code === "23505") {
          res.status(409).json({ message: "Category already exists" });
        } else {
          res.status(500).json({
            message: "failed to create category",
            error: err.message,
          });
        }
      }
    },
  );

  // POST /api/subcategories - Create a new subcategory (Admin/Software Team/Purchase Team)
  app.post(
    "/api/subcategories",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { name, category } = req.body;

        if (!name || !name.trim() || !category || !category.trim()) {
          res.status(400).json({
            message: "Subcategory name and parent category are required",
          });
          return;
        }

        const id = randomUUID();
        const userId = (req as any).user?.id;
        const result = await query(
          `INSERT INTO material_subcategories (id, name, category, created_by) 
         VALUES ($1, $2, $3, $4) 
         RETURNING id::text, name, category, created_at, created_by`,
          [id, name.trim(), category.trim(), userId || null],
        );

        res.status(201).json({ subcategory: result.rows[0] });
      } catch (err: any) {
        console.error("/api/subcategories error", err as any);
        if (err.code === "23505") {
          res.status(409).json({
            message: "Subcategory already exists for this category",
          });
        } else {
          res.status(500).json({
            message: "failed to create subcategory",
            error: err.message,
          });
        }
      }
    },
  );

  // PUT /api/categories/:name - Update a category name
  app.put(
    "/api/categories/:name",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { name: oldName } = req.params;
        const { name: newName } = req.body;

        if (!newName || !newName.trim()) {
          res.status(400).json({ message: "Category name is required" });
          return;
        }

        // Update the category
        const result = await query(
          `UPDATE material_categories SET name = $1 WHERE name = $2 RETURNING *`,
          [newName.trim(), decodeURIComponent(oldName)],
        );

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Category not found" });
          return;
        }

        // Update all subcategories that reference this category
        await query(
          `UPDATE material_subcategories SET category = $1 WHERE category = $2`,
          [newName.trim(), decodeURIComponent(oldName)],
        );

        res.json({ category: result.rows[0] });
      } catch (err: any) {
        console.error("/api/categories PUT error", err);
        if (err.code === "23505") {
          res.status(409).json({ message: "Category already exists" });
        } else {
          res.status(500).json({ message: "failed to update category", error: err.message });
        }
      }
    },
  );

  // PUT /api/subcategories/:id - Update a subcategory name
  app.put(
    "/api/subcategories/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { name: newName, category } = req.body;

        if (!newName || !newName.trim()) {
          res.status(400).json({ message: "Subcategory name is required" });
          return;
        }

        // Update the subcategory
        const result = await query(
          `UPDATE material_subcategories SET name = $1, category = $2 WHERE id = $3 RETURNING id::text, name, category, created_at, created_by`,
          [newName.trim(), category, id],
        );

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Subcategory not found" });
          return;
        }

        res.json({ subcategory: result.rows[0] });
      } catch (err: any) {
        console.error("/api/subcategories PUT error", err);
        if (err.code === "23505") {
          res.status(409).json({ message: "Subcategory already exists" });
        } else {
          res.status(500).json({ message: "failed to update subcategory", error: err.message });
        }
      }
    },
  );

  // GET /api/categories/:name/impact - Get impact of deleting a category
  app.get(
    "/api/categories/:name/impact",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const name = decodeURIComponent(req.params.name);

        const subcategories = await query("SELECT name FROM material_subcategories WHERE category = $1", [name]);
        const templates = await query("SELECT name FROM material_templates WHERE category = $1", [name]);
        const materials = await query("SELECT name FROM materials WHERE template_id IN (SELECT id FROM material_templates WHERE category = $1)", [name]);

        // Also find products associated with any of these subcategories
        const products = await query("SELECT name FROM products WHERE subcategory IN (SELECT name FROM material_subcategories WHERE category = $1)", [name]);

        res.json({
          subcategories: subcategories.rows.map(r => r.name),
          templates: templates.rows.map(r => r.name),
          materials: materials.rows.map(r => r.name),
          products: products.rows.map(r => r.name)
        });
      } catch (err) {
        console.error("/api/categories/:name/impact error", err);
        res.status(500).json({ message: "failed to get category impact" });
      }
    }
  );

  // GET /api/subcategories/:id/impact - Get impact of deleting a subcategory
  app.get(
    "/api/subcategories/:id/impact",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;

        // Find subcategory name first to query products/materials
        const subResult = await query("SELECT name FROM material_subcategories WHERE id = $1", [id]);
        if (subResult.rows.length === 0) {
          return res.status(404).json({ message: "Subcategory not found" });
        }
        const subName = subResult.rows[0].name;

        const products = await query("SELECT name FROM products WHERE LOWER(TRIM(subcategory)) = LOWER(TRIM($1))", [subName]);
        const materials = await query("SELECT name FROM materials WHERE LOWER(TRIM(subcategory)) = LOWER(TRIM($1))", [subName]);

        res.json({
          products: products.rows.map(r => r.name),
          materials: materials.rows.map(r => r.name)
        });
      } catch (err) {
        console.error("/api/subcategories/:id/impact error", err);
        res.status(500).json({ message: "failed to get subcategory impact" });
      }
    }
  );

  // POST /api/subcategories/:id/reassign - Bulk move products/materials to a different subcategory before deletion
  app.post(
    "/api/subcategories/:id/reassign",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { targetSubcategory } = req.body; // Name of the subcategory to move to

        // Find source subcategory name
        const subResult = await query("SELECT name FROM material_subcategories WHERE id = $1", [id]);
        if (subResult.rows.length === 0) {
          return res.status(404).json({ message: "Subcategory not found" });
        }
        const subName = subResult.rows[0].name;

        if (!targetSubcategory) {
          return res.status(400).json({ message: "targetSubcategory is required" });
        }

        // Reassign products
        const prodResult = await query(
          "UPDATE products SET subcategory = $1 WHERE LOWER(TRIM(subcategory)) = LOWER(TRIM($2))",
          [targetSubcategory, subName]
        );

        // Reassign materials
        const matResult = await query(
          "UPDATE materials SET subcategory = $1 WHERE LOWER(TRIM(subcategory)) = LOWER(TRIM($2))",
          [targetSubcategory, subName]
        );

        // Reassign material templates
        await query(
          "UPDATE material_templates SET subcategory = $1 WHERE LOWER(TRIM(subcategory)) = LOWER(TRIM($2))",
          [targetSubcategory, subName]
        );

        res.json({
          message: `Reassigned from "${subName}" to "${targetSubcategory}"`,
          productsUpdated: prodResult.rowCount,
          materialsUpdated: matResult.rowCount,
        });
      } catch (err) {
        console.error("/api/subcategories/:id/reassign error", err);
        res.status(500).json({ message: "failed to reassign subcategory" });
      }
    }
  );

  // DELETE /api/subcategories/:id - Archive a subcategory
  app.delete(
    "/api/subcategories/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const subResult = await query("SELECT * FROM material_subcategories WHERE id = $1", [id]);
        if (subResult.rows.length === 0) {
          return res.status(404).json({ message: "Subcategory not found" });
        }

        const archived = await archiveService.archiveItem('subcategories', id, subResult.rows[0]);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        res.json({ message: "Subcategory archived", subcategory: subResult.rows[0] });
      } catch (err: any) {
        console.error("/api/subcategories DELETE error:", {
          message: err.message,
          code: err.code,
          detail: err.detail
        });
        res.status(500).json({
          message: "failed to delete subcategory",
          error: err.message
        });
      }
    },
  );

  // GET /api/categories - List all categories created by admin (including seeded ones)
  app.get("/api/categories", async (_req, res) => {
    try {
      const result = await query(`
        SELECT * FROM material_categories 
        ORDER BY created_at DESC
      `);

      const archivedNames = await archiveService.getArchivedItemIds('categories');
      const trashedNames = await archiveService.getTrashedItemIds('categories');
      const filtered = result.rows.map((r) => r.name).filter(name => !archivedNames.includes(name) && !trashedNames.includes(name));

      res.json({ categories: filtered });
    } catch (err: unknown) {
      console.error("/api/categories error", err as any);
      res.status(500).json({ message: "failed to list categories" });
    }
  });

  // DELETE /api/categories/:name - Delete a category and its subcategories (Admin/Software Team/Purchase Team/Pre Sales)
  app.delete(
    "/api/categories/:name",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager"),
    async (req: Request, res: Response) => {
      try {
        const name = req.params.name;
        console.log("DELETE category request for:", name);
        if (!name)
          return res.status(400).json({ message: "category name required" });

        const getCat = await query("SELECT * FROM material_categories WHERE name = $1", [name]);
        if (getCat.rows.length === 0) {
          return res.status(404).json({ message: "Category not found" });
        }

        const archived = await archiveService.archiveItem('categories', name, getCat.rows[0]);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        res.json({ message: "Category archived", category: getCat.rows[0] });
      } catch (err) {
        console.error("/api/categories/:name DELETE error", err);
        res.status(500).json({ message: "failed to delete category" });
      }
    },
  );

  // GET /api/subcategories-admin - List all subcategories for admin (from DB)
  app.get("/api/subcategories-admin", async (_req, res) => {
    try {
      const result = await query(`
        SELECT id::text, name, category, created_at, created_by 
        FROM material_subcategories 
        ORDER BY category ASC, name ASC
      `);

      const archivedIds = await archiveService.getArchivedItemIds('subcategories');
      const trashedIds = await archiveService.getTrashedItemIds('subcategories');
      const filtered = result.rows.filter((r) => !(new Set(archivedIds)).has(r.id) && !(new Set(trashedIds)).has(r.id));

      res.json({ subcategories: filtered });
    } catch (err) {
      console.error("/api/subcategories-admin error", err);
      res.status(500).json({ message: "failed to list subcategories" });
    }
  });

  // GET /api/sidebar-subcategories - List all subcategories for sidebar (predefined + database)
  app.get("/api/sidebar-subcategories", async (_req, res) => {
    try {
      // Predefined subcategories with their routes and icons
      const predefinedSubcategories = [
        { id: "1", name: "Civil", href: "/estimators/civil-wall", icon: "BrickWall", category: "Estimators" },
        { id: "2", name: "Doors", href: "/estimators/doors", icon: "DoorOpen", category: "Estimators" },
        { id: "3", name: "False Ceiling", href: "/estimators/false-ceiling", icon: "Cloud", category: "Estimators" },
        { id: "4", name: "Flooring", href: "/estimators/flooring", icon: "Layers", category: "Estimators" },
        { id: "5", name: "Painting", href: "/estimators/painting", icon: "PaintBucket", category: "Estimators" },
        { id: "6", name: "Blinds", href: "/estimators/blinds", icon: "Blinds", category: "Estimators" },
        { id: "7", name: "Electrical", href: "/estimators/electrical", icon: "Zap", category: "Estimators" },
        { id: "8", name: "Plumbing", href: "/estimators/plumbing", icon: "Droplets", category: "Estimators" },
      ];

      // Get database subcategories (with trimming)
      const dbResult = await query(`
        SELECT DISTINCT TRIM(name) as name FROM material_subcategories 
        WHERE TRIM(name) != ''
        ORDER BY name ASC
      `);

      const dbSubcategoryNames = dbResult.rows.map((row) => row.name);

      // Create a set of predefined names (normalized for comparison)
      const predefinedNamesSet = new Set(
        predefinedSubcategories.map((p) => p.name.toLowerCase().trim())
      );

      // Filter out database entries that match predefined ones (case-insensitive and space-trim)
      const uniqueDbNames = dbSubcategoryNames.filter((dbName) => {
        const normalizedDbName = dbName.toLowerCase().trim();
        return !predefinedNamesSet.has(normalizedDbName);
      });

      // Combine: predefined first, then unique database entries
      const allSubcategories = [
        ...predefinedSubcategories,
        ...uniqueDbNames.map((name, idx) => ({
          id: `db_${idx}`,
          name: name,
          href: null,
          icon: "Layers",
          category: "Database",
        })),
      ];

      res.json({ subcategories: allSubcategories });
    } catch (err) {
      console.error("/api/sidebar-subcategories error", err);
      res.status(500).json({ message: "failed to list sidebar subcategories" });
    }
  });

  // ====== PRODUCTS CRUD ======

  // POST /api/products - Create a new product (Admin/Software Team/Purchase Team/Pre Sales/Product Manager/Contractor)
  app.post(
    "/api/products",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager", "contractor"),
    async (req: Request, res: Response) => {
      try {
        const { name, subcategory, category, taxCodeType, taxCodeValue, hsn_code, sac_code, image } = req.body;
        console.log('/api/products POST body ->', { name, subcategory, category, taxCodeType, taxCodeValue, hsn_code, sac_code, image: image ? "present" : "absent" });

        if (!name) {
          res.status(400).json({ message: "Product name is required" });
          return;
        }

        if (!subcategory) {
          res.status(400).json({ message: "Subcategory is required" });
          return;
        }

        const result = await query(
          `
          WITH inserted AS (
            INSERT INTO products (name, subcategory, category, tax_code_type, tax_code_value, hsn_code, sac_code, created_by, image)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING *
          )
          SELECT
            p.*,
            COALESCE(p.subcategory, '') as subcategory_name,
            COALESCE(p.category, c.name, '') as category_name
          FROM inserted p
          LEFT JOIN (
            SELECT DISTINCT ON (LOWER(TRIM(name)), LOWER(TRIM(category))) name, category
            FROM material_subcategories
            ORDER BY LOWER(TRIM(name)), LOWER(TRIM(category)), created_at DESC
          ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name)) AND (p.category IS NULL OR LOWER(TRIM(p.category)) = LOWER(TRIM(s.category)))
          LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
          `,
          [name, subcategory || null, category || null, taxCodeType || null, taxCodeValue || null, hsn_code || null, sac_code || null, req.user?.username || "unknown", image || null],
        );
        console.log('/api/products POST inserted ->', result.rows[0]);

        res.status(201).json({ product: result.rows[0] });
      } catch (err: any) {
        console.error("/api/products POST error", err);
        if (err.code === "23505") {
          // unique violation
          res.status(409).json({ message: "Product name already exists" });
        } else {
          res.status(500).json({ message: "Failed to create product" });
        }
      }
    },
  );

  // GET /api/products - List all products
  app.get("/api/products", async (req, res) => {
    try {
      const { approvedOnly } = req.query;
      let queryStr = `
        SELECT DISTINCT ON (p.id)
          p.*,
          COALESCE(p.subcategory, '') as subcategory_name,
          COALESCE(p.category, c.name, '') as category_name,
          EXISTS (
            SELECT 1 FROM step11_products WHERE product_id = p.id
            UNION ALL
            SELECT 1 FROM product_approvals WHERE product_id = p.id AND status IN ('approved', 'edit_requested', 'draft')
          ) AS is_approved,
          -- Lightweight price_updates check: does any material used by this product
          -- have a rate that diverges from what was saved in the config?
          -- Uses EXISTS so it short-circuits on the first mismatch instead of
          -- scanning all config tables for all products at once.
          (EXISTS (
            SELECT 1
            FROM step11_product_items si
            JOIN step11_products sp ON sp.id = si.step11_product_id
            JOIN materials m ON m.id::text = si.material_id::text
            WHERE sp.product_id = p.id
              AND m.approved IS TRUE
              AND ABS(COALESCE(si.supply_rate, si.rate) - m.rate) > 0.01
            LIMIT 1
          ) OR EXISTS (
            SELECT 1
            FROM product_approval_items ai
            JOIN product_approvals pa ON pa.id = ai.approval_id
            JOIN materials m ON m.id::text = ai.material_id::text
            WHERE pa.product_id = p.id
              AND (pa.status IS NULL OR pa.status = 'pending')
              AND m.approved IS TRUE
              AND ABS(COALESCE(ai.supply_rate, ai.rate) - m.rate) > 0.01
            LIMIT 1
          )) AS has_price_updates
        FROM products p
        LEFT JOIN (
          SELECT DISTINCT ON (LOWER(TRIM(name)), LOWER(TRIM(category))) name, category
          FROM material_subcategories
          ORDER BY LOWER(TRIM(name)), LOWER(TRIM(category)), created_at DESC
        ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name)) AND (p.category IS NULL OR LOWER(TRIM(p.category)) = LOWER(TRIM(s.category)))
        LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
      `;

      if (approvedOnly === 'true') {
        queryStr += ` WHERE p.id IN (SELECT DISTINCT product_id FROM product_approvals WHERE status = 'approved')`;
      }

      queryStr += ` ORDER BY p.id, p.created_at DESC`;
      const result = await query(queryStr);
      const archivedIds = await archiveService.getArchivedItemIds('products');
      const trashedIds = await archiveService.getTrashedItemIds('products');
      const archivedSet = new Set(archivedIds);
      const trashedSet = new Set(trashedIds);
      const filtered = result.rows.filter((r: any) => !archivedSet.has(r.id) && !trashedSet.has(r.id));

      res.json({ products: filtered });
    } catch (err) {
      console.error("/api/products GET error", err);
      res.status(500).json({ message: "Failed to list products" });
    }
  });

  // PUT /api/products/:id - Update a product
  app.put(
    "/api/products/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager", "contractor"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { name, subcategory, category, taxCodeType, taxCodeValue, hsn_code, sac_code, hsnCode, sacCode, image } = req.body;

        // Support both hsn_code (db style) and hsnCode (frontend style)
        // Prioritize camelCase (hsnCode/sacCode) if both are present to reflect latest frontend intent
        const finalHsnCode = hsnCode !== undefined ? hsnCode : hsn_code;
        const finalSacCode = sacCode !== undefined ? sacCode : sac_code;

        console.log(`/api/products/${id} PUT body ->`, { name, subcategory, category, hsn_code: finalHsnCode, sac_code: finalSacCode, image: image ? "present" : "absent" });

        if (!name) {
          res.status(400).json({ message: "Product name is required" });
          return;
        }

        if (!subcategory) {
          res.status(400).json({ message: "Subcategory is required" });
          return;
        }

        const result = await query(
          `
          WITH updated AS (
            UPDATE products 
            SET name = $1, subcategory = $2, tax_code_type = $3, tax_code_value = $4, hsn_code = $5, sac_code = $6, image = $8, category = $9
            WHERE id = $7
            RETURNING *
          )
          SELECT
            p.*,
            COALESCE(p.subcategory, '') as subcategory_name,
            COALESCE(p.category, c.name, '') as category_name
          FROM updated p
          LEFT JOIN (
            SELECT DISTINCT ON (LOWER(TRIM(name)), LOWER(TRIM(category))) name, category
            FROM material_subcategories
            ORDER BY LOWER(TRIM(name)), LOWER(TRIM(category)), created_at DESC
          ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name)) AND (p.category IS NULL OR LOWER(TRIM(p.category)) = LOWER(TRIM(s.category)))
          LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
          `,
          [name, subcategory, taxCodeType || null, taxCodeValue || null, finalHsnCode || null, finalSacCode || null, id, image || null, category || null],
        );
        console.log(`/api/products/${id} PUT updated ->`, result.rows[0]);

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Product not found" });
          return;
        }

        res.json({ product: result.rows[0] });
      } catch (err: any) {
        console.error("/api/products PUT error", err);
        if (err.code === "23505") {
          res.status(409).json({ message: "Product name already exists" });
        } else {
          res.status(500).json({ message: "Failed to update product" });
        }
      }
    },
  );

  // DELETE /api/products/:id - Delete a product
  app.delete(
    "/api/products/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "product_manager", "contractor"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;

        const result = await query(
          "SELECT * FROM products WHERE id = $1",
          [id],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Product not found" });
          return;
        }

        const archived = await archiveService.archiveItem('products', id, result.rows[0]);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        res.json({ message: "Product archived", product: result.rows[0] });
      } catch (err) {
        console.error("/api/products DELETE error", err);
        res.status(500).json({ message: "Failed to delete product" });
      }
    },
  );

  // GET /api/products/:id - Get a single product by ID
  app.get("/api/products/:id", async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const result = await query(
        `
        SELECT
          p.*,
          s.name as subcategory_name,
          c.name as category_name
        FROM products p
        LEFT JOIN (
          SELECT DISTINCT ON (LOWER(TRIM(name))) name, category
          FROM material_subcategories
          ORDER BY LOWER(TRIM(name)), (CASE WHEN category = 'Demolishing' THEN 1 ELSE 0 END) ASC, created_at DESC
        ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name))
        LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
        WHERE p.id = $1
      `,
        [id],
      );

      if (result.rows.length === 0) {
        res.status(404).json({ message: "Product not found" });
        return;
      }

      res.json({ product: result.rows[0] });
    } catch (err) {
      console.error("/api/products/:id GET error", err);
      res.status(500).json({ message: "Failed to get product" });
    }
  });

  // ====== MATERIAL SUBMISSIONS ======

  // POST /api/material-submissions - Submit a material for approval
  app.post(
    "/api/material-submissions",
    authMiddleware,
    requireRole("supplier", "purchase_team", "admin", "software_team", "pre_sales"),
    async (req: Request, res: Response) => {
      try {
        let {
          template_id,
          shop_id,
          rate,
          unit,
          brandname,
          modelnumber,
          subcategory,
          category,
          product,
          technicalspecification,
          dimensions,
          finishtype,
          metaltype,
        } = req.body;

        // Ensure template_id provided
        if (!template_id) {
          res.status(400).json({ message: "template_id is required" });
          return;
        }

        // If shop_id not provided and the requester is a supplier, auto-select their primary shop
        if (!shop_id && (req as any).user?.role === "supplier") {
          try {
            const ownerId = (req as any).user?.id;
            const shopsResult = await query(
              "SELECT id FROM shops WHERE owner_id = $1 ORDER BY created_at DESC",
              [ownerId],
            );
            if (shopsResult.rows.length === 0) {
              res.status(400).json({ message: "No shop found for supplier. Please create a shop first." });
              return;
            }
            shop_id = shopsResult.rows[0].id;
          } catch (err) {
            console.error("/api/material-submissions - failed to lookup supplier shop", err);
            res.status(500).json({ message: "failed to determine supplier shop" });
            return;
          }
        }

        if (!shop_id) {
          res.status(400).json({ message: "shop_id is required" });
          return;
        }

        // Inherit HSN/SAC from template if not provided
        let hsn_code = (req.body as any).hsn_code || (req.body as any).hsnCode || null;
        let sac_code = (req.body as any).sac_code || (req.body as any).sacCode || null;

        if (template_id && (!hsn_code || !sac_code)) {
          try {
            const templateRes = await query("SELECT hsn_code, sac_code FROM material_templates WHERE id = $1", [template_id]);
            if (templateRes.rows.length > 0) {
              const t = templateRes.rows[0];
              if (!hsn_code) hsn_code = t.hsn_code;
              if (!sac_code) sac_code = t.sac_code;
            }
          } catch (e) { console.warn("[POST /api/material-submissions] Could not fetch template for fallback codes", e); }
        }

        // Ensure metaltype/materialtype handled consistently
        let final_metaltype = metaltype || (req.body as any).materialtype || (req.body as any).materialType || (req.body as any).metalType || null;

        // Quantity-Based Project Pricing — optional min/max quantity range
        // for this submission's Project Pricing rule. Only validated/used
        // when provided; leaving both empty keeps today's behavior.
        const minQuantityRaw = (req.body as any).min_quantity ?? (req.body as any).minQuantity;
        const maxQuantityRaw = (req.body as any).max_quantity ?? (req.body as any).maxQuantity;
        const quantityRangeError = validateQuantityRange(minQuantityRaw, maxQuantityRaw);
        if (quantityRangeError) {
          res.status(400).json({ message: quantityRangeError });
          return;
        }
        const minQuantity = parseSafeNumeric(minQuantityRaw);
        const maxQuantity = parseSafeNumeric(maxQuantityRaw);

        // Check for duplicate submission within last 10 seconds with exact field matching
        const duplicateCheck = await query(
          `SELECT id FROM material_submissions 
           WHERE template_id = $1 AND shop_id = $2 AND rate = $3 
           AND COALESCE(brandname, '') = COALESCE($4, '')
           AND COALESCE(modelnumber, '') = COALESCE($5, '')
           AND COALESCE(dimensions, '') = COALESCE($6, '')
           AND COALESCE(unit, '') = COALESCE($7, '')
           AND submitted_at > NOW() - INTERVAL '10 seconds'
           LIMIT 1`,
          [template_id, shop_id, rate, brandname || '', modelnumber || '', dimensions || '', unit || '']
        );

        if (duplicateCheck.rows.length > 0) {
          console.log("[POST /api/material-submissions] Blocking exact duplicate submission detected within 10s window");
          res.status(409).json({ message: "Duplicate submission detected. Please wait a moment." });
          return;
        }

        const id = randomUUID();
        const result = await query(
          `INSERT INTO material_submissions (id, template_id, shop_id, rate, unit, brandname, modelnumber, subcategory, category, product, technicalspecification, dimensions, finishtype, metaltype, image, hsn_code, sac_code, submitted_by, submitted_at, approved, is_project_pricing, min_quantity, max_quantity)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NOW(), NULL, $19, $20, $21)
           RETURNING *`,
          [
            id,
            template_id,
            shop_id,
            rate,
            unit,
            brandname || null,
            modelnumber || null,
            subcategory || (req.body as any).subCategory || null,
            category || null,
            product || null,
            technicalspecification || (req.body as any).technicalSpecification || null,
            dimensions || (req.body as any).Dimensions || null,
            finishtype || (req.body as any).finishType || null,
            final_metaltype,
            (req.body as any)?.image || null,
            hsn_code,
            sac_code,
            (req as any).user?.id,
            !!((req.body as any).is_project_pricing || (req.body as any).isProjectPricing),
            minQuantity,
            maxQuantity,
          ],
        );

        res.status(201).json({ submission: result.rows[0] });
      } catch (err: any) {
        console.error("/api/material-submissions POST error", err);
        res.status(500).json({ message: "failed to submit material" });
      }
    },
  );

  // ── Generate BOM: Change Shop & Rate (new, isolated feature) ───────────
  // POST /api/material-submissions/bom-shop-rate - Request a different shop
  // + rate for a material already used on a Generate BOM line. Creates a
  // material_submissions row (source='generate_bom') so it shows up on the
  // same Materials Approval screen as other material requests. The BOM line
  // itself is left untouched until an admin approves the request.
  app.post(
    "/api/material-submissions/bom-shop-rate",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { previous_material_id, new_shop_id, new_rate, boq_item_id, boq_version_id } = req.body;

        if (!previous_material_id || !new_shop_id || new_rate === undefined || new_rate === null || !boq_item_id) {
          res.status(400).json({ message: "previous_material_id, new_shop_id, new_rate and boq_item_id are required" });
          return;
        }

        const parsedRate = Number(new_rate);
        if (!Number.isFinite(parsedRate) || parsedRate < 0) {
          res.status(400).json({ message: "new_rate must be a valid non-negative number" });
          return;
        }

        // Look up the new shop's name for display
        const shopResult = await query("SELECT id, name FROM shops WHERE id = $1", [new_shop_id]);
        if (shopResult.rows.length === 0) {
          res.status(404).json({ message: "Selected shop was not found" });
          return;
        }
        const requestedShopName = shopResult.rows[0].name;

        // Look up the current shop/rate/name for this exact line on this BOQ
        // item, so the approval screen can show a clear before/after — pulled
        // from the live boq_items row (per-project pricing may differ from
        // the materials catalog default).
        let previousShopName: string | null = null;
        let previousRate: number | null = null;
        let materialName: string | null = null;
        let unit: string | null = null;
        try {
          const itemResult = await query("SELECT table_data FROM boq_items WHERE id = $1", [boq_item_id]);
          if (itemResult.rows.length > 0) {
            const tableData = typeof itemResult.rows[0].table_data === "string"
              ? JSON.parse(itemResult.rows[0].table_data)
              : itemResult.rows[0].table_data;
            const matchLine = (line: any) => (line?.id === previous_material_id || line?.materialId === previous_material_id);
            const line =
              (tableData?.materialLines || []).find(matchLine) ||
              (tableData?.step11_items || []).find(matchLine);
            if (line) {
              previousShopName = line.shop_name ?? null;
              previousRate = Number(
                line.supplyRate !== undefined ? line.supplyRate : (line.supply_rate ?? line.rateSqft ?? line.rate ?? 0)
              );
              materialName = line.name || line.title || line.description || null;
              unit = line.unit || null;
            }
          }
        } catch (e) {
          console.warn("[POST /api/material-submissions/bom-shop-rate] Could not look up current line for previous shop/rate", e);
        }

        // Fall back to the materials catalog row if the line lookup above failed
        if (previousShopName === null || previousRate === null || !materialName) {
          try {
            const matResult = await query(
              `SELECT m.rate, m.unit, COALESCE(mt.name, m.name) as name, s.name as shop_name
               FROM materials m
               LEFT JOIN material_templates mt ON m.template_id = mt.id
               LEFT JOIN shops s ON m.shop_id = s.id
               WHERE m.id = $1`,
              [previous_material_id],
            );
            if (matResult.rows.length > 0) {
              const m = matResult.rows[0];
              if (previousShopName === null) previousShopName = m.shop_name;
              if (previousRate === null) previousRate = Number(m.rate);
              if (!materialName) materialName = m.name;
              if (!unit) unit = m.unit;
            }
          } catch (e) {
            console.warn("[POST /api/material-submissions/bom-shop-rate] Could not look up materials catalog fallback", e);
          }
        }

        const id = randomUUID();
        const result = await query(
          `INSERT INTO material_submissions (
            id, source, previous_material_id, material_name, unit, shop_id,
            rate, previous_shop_name, previous_rate, requested_shop_name,
            boq_item_id, boq_version_id, submitted_by, submitted_at, approved
          ) VALUES ($1, 'generate_bom', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NULL)
          RETURNING *`,
          [
            id,
            previous_material_id,
            materialName,
            unit,
            new_shop_id,
            parsedRate,
            previousShopName,
            previousRate,
            requestedShopName,
            boq_item_id,
            boq_version_id || null,
            (req as any).user?.id,
          ],
        );

        res.status(201).json({ submission: result.rows[0] });
      } catch (err: any) {
        console.error("/api/material-submissions/bom-shop-rate POST error", err);
        res.status(500).json({ message: "failed to submit shop/rate change request" });
      }
    },
  );

  // GET /api/material-submissions/bom-pending - List Change Shop & Rate
  // requests for a given BOQ version (used to show pending badges on BOQ
  // lines and to keep "Submit for Approval" disabled while any are unresolved).
  app.get(
    "/api/material-submissions/bom-pending",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { boq_version_id } = req.query;
        if (!boq_version_id) {
          res.json({ requests: [] });
          return;
        }
        const result = await query(
          `SELECT id, previous_material_id, boq_item_id, boq_version_id, material_name, unit,
                  shop_id, rate, previous_shop_name, previous_rate, requested_shop_name,
                  submitted_by, submitted_at, approved, approval_reason
           FROM material_submissions
           WHERE source = 'generate_bom' AND boq_version_id = $1
           ORDER BY submitted_at DESC`,
          [boq_version_id],
        );
        res.json({ requests: result.rows });
      } catch (err: any) {
        console.error("/api/material-submissions/bom-pending GET error", err);
        res.status(500).json({ message: "failed to fetch shop/rate change requests" });
      }
    },
  );

  // GET /api/supplier/my-shops - Get shops owned by the current supplier
  app.get(
    "/api/supplier/my-shops",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const userId = (req as any).user?.id;
        if (!userId) {
          return res
            .status(401)
            .json({ message: "Unauthorized: user not authenticated" });
        }

        // Get shops owned by this user
        const result = await query(
          "SELECT * FROM shops WHERE owner_id = $1 ORDER BY created_at DESC",
          [userId],
        );

        res.json({ shops: result.rows });
      } catch (err: any) {
        console.error("/api/supplier/my-shops error", err);
        res.status(500).json({ message: "failed to get shops" });
      }
    },
  );

  // GET /api/supplier/my-submissions - Get submissions for the current supplier/purchase_team/admin user
  app.get(
    "/api/supplier/my-submissions",
    authMiddleware,
    requireRole("supplier", "purchase_team", "admin"),
    async (req: Request, res: Response) => {
      try {
        const userId = (req as any).user?.id;
        console.log(
          "[supplier/my-submissions] fetching shops for user:",
          userId,
        );

        // Get shops owned by this user
        const shopsResult = await query(
          "SELECT id as shop_id FROM shops WHERE owner_id = $1",
          [userId],
        );
        const shopIds = shopsResult.rows.map((row: any) => row.shop_id);

        if (shopIds.length === 0) {
          return res.json({ submissions: [] });
        }

        // Get submissions for these shops
        const result = await query(
          `SELECT ms.*, mt.name as template_name, mt.code as template_code, mt.category, s.name as shop_name
           FROM material_submissions ms
           JOIN material_templates mt ON ms.template_id = mt.id
           JOIN shops s ON ms.shop_id = s.id
           WHERE ms.shop_id = ANY($1)
           ORDER BY ms.submitted_at DESC`,
          [shopIds],
        );

        const submissions = result.rows.map((row: any) => ({
          id: row.id,
          status:
            row.approved === true
              ? "approved"
              : row.approved === false
                ? "rejected"
                : "pending",
          submission: row,
        }));

        res.json({ submissions });
      } catch (err: any) {
        console.error("/api/supplier/my-submissions error", err);
        res.status(500).json({ message: "failed to get submissions" });
      }
    },
  );

  // GET /api/supplier/my-materials - Get ALL materials (approved, pending, rejected) for this supplier's shops
  // This combines: approved materials from `materials` table + all submissions from `material_submissions`
  app.get(
    "/api/supplier/my-materials",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const userId = (req as any).user?.id;
        if (!userId) {
          return res.status(401).json({ message: "Unauthorized" });
        }

        // Get all shops owned by this supplier
        const shopsResult = await query(
          "SELECT id, name, location FROM shops WHERE owner_id = $1",
          [userId]
        );
        const shops = shopsResult.rows;
        const shopIds = shops.map((s: any) => s.id);

        if (shopIds.length === 0) {
          return res.json({ materials: [] });
        }

        // ?lite=1 leaves out the pictures (large base64 text) so the list arrives quickly.
        const lite = req.query.lite === "1";

        // Fetch from `materials` table (approved materials for these shops)
        const materialsResult = await query(
          `SELECT m.id::text, COALESCE(mt.name, m.name) as name, COALESCE(mt.code, m.code) as code, m.rate, m.unit,
                  COALESCE(m.category, mt.category) as category,
                  COALESCE(m.subcategory, mt.subcategory) as subcategory,
                  m.brandname, m.modelnumber, m.technicalspecification,
                  m.dimensions, m.finishtype, m.metaltype,
                  ${lite ? "NULL" : "COALESCE(m.image, mt.image)"} as image,
                  m.shop_id, s.name as shop_name,
                  m.template_id,
                  m.approved,
                  'material' as source
           FROM materials m
           LEFT JOIN material_templates mt ON m.template_id = mt.id
           LEFT JOIN shops s ON m.shop_id = s.id
           WHERE m.shop_id = ANY($1) AND COALESCE(m.disabled, false) = false
           ORDER BY m.created_at DESC`,
          [shopIds]
        );

        // Fetch from `material_submissions` table (submitted but may not yet be in materials)
        const submissionsResult = await query(
          `SELECT ms.id::text,
                  mt.name, mt.code,
                  ms.rate, ms.unit,
                  mt.category, mt.subcategory,
                  ms.brandname, ms.modelnumber, ms.technicalspecification,
                  ms.dimensions, ms.finishtype, ms.metaltype,
                  ${lite ? "NULL" : "mt.image"} as image,
                  ms.shop_id, s.name as shop_name,
                  ms.template_id,
                  ms.approved,
                  'submission' as source
           FROM material_submissions ms
           JOIN material_templates mt ON ms.template_id = mt.id
           LEFT JOIN shops s ON ms.shop_id = s.id
           WHERE ms.shop_id = ANY($1)
           ORDER BY ms.submitted_at DESC`,
          [shopIds]
        );

        // Combine: materials first, then submissions that don't already have a matching material.
        // NOTE: when a submission is approved, a NEW row is inserted into `materials` with a brand-new
        // id (see POST /api/material-submissions/:id/approve) — the original submission row stays in
        // `material_submissions` with approved=true. So the same real-world item ends up as two rows
        // with two different ids, and deduping by id alone never matches them (hence the duplicate
        // entries in the supplier's My Materials list). Dedupe by (shop_id, template_id) instead, since
        // that pair is shared between a submission and the material it produced.
        const allMaterials = materialsResult.rows;
        const submissions = submissionsResult.rows;

        const seen = new Set(
          allMaterials.map((m: any) => `${m.shop_id}::${m.template_id}`)
        );
        const extra = submissions.filter(
          (s: any) => !seen.has(`${s.shop_id}::${s.template_id}`)
        );
        const combined = [...allMaterials, ...extra];

        return res.json({ materials: combined, shops });
      } catch (err: any) {
        console.error("/api/supplier/my-materials error", err);
        res.status(500).json({ message: "failed to load supplier materials" });
      }
    }
  );

  // GET /api/my-material-submissions - Decisions (approved / rejected) on the CURRENT user's own
  // material submissions, so they can be shown in-app. Read-only, additive: nothing else uses it.
  app.get(
    "/api/my-material-submissions",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const uid = (req as any).user?.id;
        if (!uid) { res.json({ submissions: [] }); return; }
        const result = await query(
          `SELECT ms.id, ms.approved, ms.approval_reason, ms.rate, ms.unit, ms.submitted_at, ms.source,
                  COALESCE(mt.name, ms.material_name) AS material_name,
                  COALESCE(s.name, ms.requested_shop_name) AS shop_name
           FROM material_submissions ms
           LEFT JOIN material_templates mt ON ms.template_id = mt.id
           LEFT JOIN shops s ON ms.shop_id = s.id
           WHERE ms.submitted_by = $1
             AND ms.approved IS NOT NULL
             AND ms.submitted_at > NOW() - INTERVAL '45 days'
           ORDER BY ms.submitted_at DESC
           LIMIT 50`,
          [uid],
        );
        res.json({
          submissions: result.rows.map((r: any) => ({
            id: String(r.id),
            status: r.approved === true ? "approved" : "rejected",
            materialName: r.material_name || "Material",
            shopName: r.shop_name || "",
            rate: r.rate,
            unit: r.unit || "",
            reason: r.approval_reason || "",
            source: r.source || "",
            submittedAt: r.submitted_at,
          })),
        });
      } catch (err) {
        console.error("/api/my-material-submissions error", err);
        res.status(500).json({ message: "failed to load your material submissions" });
      }
    },
  );

  // GET /api/material-submissions-pending-approval - List pending material submissions (Admin/Software/Purchase)
  app.get(
    "/api/material-submissions-pending-approval",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "finance_team"),
    async (_req, res) => {
      try {
        const result = await query(`
          SELECT ms.*, 
                 COALESCE(mt.name, mt2.name, m.name, ms.material_name) as template_name, 
                 COALESCE(mt.code, mt2.code, m.code) as template_code, 
                 COALESCE(mt.category, mt2.category, m.category) as template_category,
                 COALESCE(ms.brandname, m.brandname) as brandname,
                 COALESCE(ms.subcategory, m.subcategory) as subcategory,
                 COALESCE(ms.technicalspecification, m.technicalspecification) as technicalspecification,
                 COALESCE(s.name, ms.requested_shop_name) as shop_name, 
                 u.username as submitted_by_username
          FROM material_submissions ms
          LEFT JOIN material_templates mt ON ms.template_id = mt.id
          LEFT JOIN materials m ON m.id = CASE WHEN ms.previous_material_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ms.previous_material_id::uuid ELSE NULL END
          LEFT JOIN material_templates mt2 ON m.template_id = mt2.id
          LEFT JOIN shops s ON ms.shop_id = s.id
          LEFT JOIN users u ON ms.submitted_by = u.id
          WHERE ms.approved IS NULL
          ORDER BY ms.submitted_at DESC
        `);

        const submissions = result.rows.map((row: any) => ({
          id: row.id,
          status: "pending",
          submission: row,
        }));

        res.json({ submissions });
      } catch (err) {
        console.error("/api/material-submissions-pending-approval error", err);
        res
          .status(500)
          .json({ message: "failed to list pending material submissions" });
      }
    },
  );

  // POST /api/material-submissions/:id/approve - Approve a material submission
  app.post(
    "/api/material-submissions/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const submissionResult = await query(
          "SELECT * FROM material_submissions WHERE id = $1",
          [id],
        );

        if (submissionResult.rows.length === 0) {
          res.status(404).json({ message: "Submission not found" });
          return;
        }

        const submission = submissionResult.rows[0];

        if (submission.approved === true) {
          console.log(`[POST /api/material-submissions/:id/approve] Submission ${id} already approved, skipping creation.`);
          res.status(400).json({ message: "This submission has already been approved." });
          return;
        }

        // Generate BOM: Change Shop & Rate — this is a request to change the
        // shop/rate of an EXISTING material on a BOQ line, not a brand-new
        // catalog material, so it skips the materials-table insert entirely
        // and instead writes the new shop/rate onto the specific BOQ line.
        if (submission.source === "generate_bom") {
          const updateResult = await query(
            "UPDATE material_submissions SET approved = true WHERE id = $1 RETURNING *",
            [id],
          );
          const approvedReq = updateResult.rows[0];

          try {
            const itemResult = await query("SELECT table_data FROM boq_items WHERE id = $1", [approvedReq.boq_item_id]);
            if (itemResult.rows.length > 0) {
              const tableData = typeof itemResult.rows[0].table_data === "string"
                ? JSON.parse(itemResult.rows[0].table_data)
                : itemResult.rows[0].table_data;
              const matchLine = (line: any) => (line?.id === approvedReq.previous_material_id || line?.materialId === approvedReq.previous_material_id);
              let updated = false;

              if (tableData && Array.isArray(tableData.materialLines)) {
                tableData.materialLines = tableData.materialLines.map((line: any) => {
                  if (matchLine(line)) {
                    line.shop_name = approvedReq.requested_shop_name;
                    line.shop_id = approvedReq.shop_id;
                    line.supplyRate = Number(approvedReq.rate);
                    line.installRate = 0;
                    updated = true;
                  }
                  return line;
                });
              }
              if (tableData && Array.isArray(tableData.step11_items)) {
                tableData.step11_items = tableData.step11_items.map((line: any) => {
                  if (matchLine(line)) {
                    line.shop_name = approvedReq.requested_shop_name;
                    line.shop_id = approvedReq.shop_id;
                    line.supply_rate = Number(approvedReq.rate);
                    line.install_rate = 0;
                    updated = true;
                  }
                  return line;
                });
              }
              if (updated) {
                await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(tableData), approvedReq.boq_item_id]);
              }
            }

            const approvedBy = (req as any).user?.id;
            const approvedByName = (req as any).user?.fullName || (req as any).user?.username;
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason)
               VALUES ($1, $2, $3, $4, $5)`,
              [
                approvedReq.boq_version_id,
                approvedBy,
                approvedByName,
                "Shop & Rate Change Approved",
                JSON.stringify({
                  material_name: approvedReq.material_name,
                  previous_shop_name: approvedReq.previous_shop_name,
                  previous_rate: approvedReq.previous_rate,
                  new_shop_name: approvedReq.requested_shop_name,
                  new_rate: approvedReq.rate,
                  approved_by: approvedByName,
                  status: "approved",
                }),
              ],
            );
          } catch (e) {
            console.error("[POST /api/material-submissions/:id/approve] Failed to apply generate_bom shop/rate change to BOQ line", e);
          }

          // Instead of returning early, we let it fall through to create a new material entry
          // as requested, so the new shop/rate is available globally.
          // res.json({ submission: approvedReq });
          // return;
        }

        let template: any = {};
        if (submission.template_id) {
          const templateResult = await query(
            "SELECT * FROM material_templates WHERE id = $1",
            [submission.template_id],
          );
          template = templateResult.rows[0] || {};
        } else if (submission.previous_material_id && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(submission.previous_material_id)) {
          const templateResult = await query(
            "SELECT * FROM materials WHERE id = $1",
            [submission.previous_material_id],
          );
          template = templateResult.rows[0] || {};
        }

        const materialId = randomUUID();
        await query(
          `INSERT INTO materials (id, name, code, rate, shop_id, unit, category, brandname, modelnumber, subcategory, product, technicalspecification, template_id, image, hsn_code, sac_code, approved, is_project_pricing, min_quantity, max_quantity, dimensions, finishtype, metaltype)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, true, $17, $18, $19, $20, $21, $22)`,
          [
            materialId,
            template.name || submission.material_name,
            template.code || `CUST-${Math.floor(Math.random() * 1000000)}`,
            submission.rate,
            submission.shop_id,
            submission.unit || template.unit,
            submission.category || template.category,
            submission.brandname || template.brandname,
            submission.modelnumber || template.modelnumber,
            submission.subcategory || template.subcategory,
            submission.product || template.product,
            submission.technicalspecification || template.technicalspecification,
            submission.template_id || template.template_id,
            submission.image || template.image || null,
            submission.hsn_code || submission.hsnCode || template.hsn_code || null,
            submission.sac_code || submission.sacCode || template.sac_code || null,
            submission.is_project_pricing === true,
            // Quantity-Based Project Pricing: carry the optional range from
            // the submission through to the approved material. NULL when
            // the submitter never set a range, same as before this feature.
            submission.min_quantity ?? null,
            submission.max_quantity ?? null,
            submission.dimensions || template.dimensions || null,
            submission.finishtype || template.finishtype || null,
            submission.metaltype || template.metaltype || null,
          ],
        );

        // BOM Excel "Map to Shop": show the approved shop on the BOM line itself.
        // Only for rows created by /api/material-mapping/submit (new_material + boq_item_id,
        // no previous_material_id). Writes shop only; qty/rate/totals are not touched.
        if (submission.source === "new_material" && submission.boq_item_id && !submission.previous_material_id) {
          try {
            const bi = await query("SELECT table_data FROM boq_items WHERE id = $1", [submission.boq_item_id]);
            if (bi.rows.length > 0) {
              const td = typeof bi.rows[0].table_data === "string" ? JSON.parse(bi.rows[0].table_data) : bi.rows[0].table_data;
              if (td && td.import_source === "excel" && Array.isArray(td.step11_items)) {
                const shopRow = await query("SELECT name FROM shops WHERE id::text = $1", [String(submission.shop_id)]);
                const shopNm = shopRow.rows[0]?.name || submission.requested_shop_name;
                td.step11_items = td.step11_items.map((l: any) => ({ ...l, shop_name: shopNm, shop_id: submission.shop_id, material_id: materialId }));
                td.shop_name = shopNm;
                td.shop_id = submission.shop_id;
                td.material_id = materialId;
                // HSN / SAC / category / subcategory approved with the material
                if (submission.hsn_code) { td.hsn_code = submission.hsn_code; td.hsn_sac_type = "hsn"; td.hsn_sac_code = submission.hsn_code; }
                if (submission.sac_code) { td.sac_code = submission.sac_code; if (!submission.hsn_code) { td.hsn_sac_type = "sac"; td.hsn_sac_code = submission.sac_code; } }
                if (submission.category) {
                  td.category = submission.category;
                  td.step11_items = td.step11_items.map((l: any) => ({ ...l, category: submission.category }));
                }
                if (submission.subcategory) td.subcategory = submission.subcategory;
                await query("UPDATE boq_items SET table_data = $1 WHERE id = $2", [JSON.stringify(td), submission.boq_item_id]);
              }
            }
          } catch (e) {
            console.error("[approve] Failed to apply shop to BOM Excel line", e);
          }
        }

        const updateResult = await query(
          "UPDATE material_submissions SET approved = true WHERE id = $1 RETURNING *",
          [id],
        );

        // Material Approval History: stamp who/when approved and link the new
        // material back to its submission. Best-effort and AFTER the approval
        // above, so a failure here can never affect the approval itself.
        try {
          const approver = (req as any).user;
          const approverName = approver?.fullName || approver?.username || null;
          await query(
            "UPDATE material_submissions SET approved_by = $2, approved_by_name = $3, approved_at = NOW() WHERE id = $1",
            [id, approver?.id ?? null, approverName],
          );
          await query(
            `UPDATE materials
                SET source_submission_id = $2, approved_by = $3, approved_by_name = $4, approved_at = NOW()
              WHERE id = $1`,
            [materialId, String(id), approver?.id ?? null, approverName],
          );
        } catch (trackErr) {
          console.warn("[approve] could not record approval tracking (non-fatal)", (trackErr as any)?.message || trackErr);
        }

        res.json({
          submission: updateResult.rows[0],
          material: { id: materialId },
        });
      } catch (err: any) {
        console.error("/api/material-submissions/:id/approve error", err);
        res
          .status(500)
          .json({ message: "failed to approve material submission" });
      }
    },
  );

  // GET /api/admin/duplicates/materials - Find duplicate materials
  //
  // Duplicate rule: the SAME material (name, case/whitespace-insensitive) in the
  // SAME shop at the SAME rate. Category, subcategory, brand (including "brand vs
  // no brand"), unit, model etc. are deliberately NOT part of the key. Different
  // shop or different rate => never a duplicate. Materials with no shop or no
  // rate are skipped (there is no "same shop"/"same rate" to compare).
  //
  // The response keeps every field the original endpoint returned (so the cleanup
  // flow is unchanged) and adds shop_name + `members` (per-record details and
  // approval info). If the approval-tracking columns are not available for any
  // reason, it falls back to the same grouping without the approval details.
  app.get(
    "/api/admin/duplicates/materials",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (_req, res) => {
      const groupSql = (membersExpr: string, joins: string) => `SELECT
            MIN(REGEXP_REPLACE(TRIM(m.name), '\\s+', ' ', 'g')) as name, m.shop_id, MIN(s.name) as shop_name, m.rate,
            MIN(m.unit) as unit, MIN(m.category) as category, MIN(m.subcategory) as subcategory,
            MIN(m.product) as product, MIN(m.brandname) as brandname, MIN(m.modelnumber) as modelnumber,
            MIN(m.dimensions) as dimensions, MIN(m.finishtype) as finishtype, MIN(m.technicalspecification) as technicalspecification,
            COUNT(*) as duplicate_count,
            ARRAY_AGG(m.id ORDER BY m.created_at ASC) as ids,
            ARRAY_AGG(m.created_at ORDER BY m.created_at ASC) as creation_dates,
            ${membersExpr} as members
          FROM materials m
          LEFT JOIN shops s ON s.id::text = m.shop_id::text
          ${joins}
          WHERE m.shop_id IS NOT NULL
            AND m.rate IS NOT NULL
            AND TRIM(COALESCE(m.name, '')) <> ''
          GROUP BY
            m.shop_id, m.rate,
            REGEXP_REPLACE(LOWER(TRIM(COALESCE(m.name, ''))), '\\s+', ' ', 'g')
          HAVING COUNT(*) > 1
          ORDER BY COUNT(*) DESC, MIN(m.name) ASC`;

      const enriched = groupSql(
        `JSON_AGG(JSON_BUILD_OBJECT(
              'id', m.id,
              'brandname', m.brandname,
              'category', m.category,
              'subcategory', m.subcategory,
              'unit', m.unit,
              'created_at', m.created_at,
              'approved', m.approved,
              'submitted_by_name', COALESCE(u.full_name, u.username),
              'submitted_at', ms.submitted_at,
              'approved_by_name', COALESCE(m.approved_by_name, ms.approved_by_name),
              'approved_at', COALESCE(m.approved_at, ms.approved_at)
            ) ORDER BY m.created_at ASC)`,
        `LEFT JOIN material_submissions ms ON ms.id::text = m.source_submission_id
          LEFT JOIN users u ON u.id::text = ms.submitted_by::text`,
      );
      const basic = groupSql(
        `JSON_AGG(JSON_BUILD_OBJECT(
              'id', m.id,
              'brandname', m.brandname,
              'category', m.category,
              'subcategory', m.subcategory,
              'unit', m.unit,
              'created_at', m.created_at,
              'approved', m.approved
            ) ORDER BY m.created_at ASC)`,
        "",
      );

      try {
        let result;
        try {
          result = await query(enriched);
        } catch (enrichErr) {
          console.warn("[duplicates] approval details unavailable, using basic grouping:", (enrichErr as any)?.message || enrichErr);
          result = await query(basic);
        }
        res.json({ duplicates: result.rows });
      } catch (err) {
        console.error("GET /api/admin/duplicates/materials error", err);
        res.status(500).json({ message: "failed to fetch duplicates" });
      }
    }
  );

  // GET /api/materials/:id/approval-history - who submitted / approved a material and when.
  // Read-only. Uses the submission link when recorded; for older materials (approved
  // before tracking existed) it falls back to the approved submission with the same
  // template + shop + rate and says so via `linkedBy: "inferred"`. Anything that was
  // never stored is returned as null (shown as "not recorded"), never guessed.
  app.get(
    "/api/materials/:id/approval-history",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const id = req.params.id;
        const mr = await query("SELECT * FROM materials WHERE id::text = $1", [id]);
        if (mr.rows.length === 0) {
          res.status(404).json({ message: "not found" });
          return;
        }
        const m = mr.rows[0];

        const subSelect = `SELECT ms.id, ms.submitted_by, ms.submitted_at, ms.approved, ms.approved_by, ms.approved_by_name, ms.approved_at,
                                  COALESCE(u.full_name, u.username) AS submitted_by_name
                           FROM material_submissions ms
                           LEFT JOIN users u ON u.id::text = ms.submitted_by::text`;
        let sub: any = null;
        let linkedBy: "recorded" | "inferred" | "none" = "none";
        if (m.source_submission_id) {
          const r = await query(`${subSelect} WHERE ms.id::text = $1`, [String(m.source_submission_id)]);
          if (r.rows[0]) { sub = r.rows[0]; linkedBy = "recorded"; }
        }
        if (!sub && m.template_id && m.shop_id) {
          const r = await query(
            `${subSelect}
              WHERE ms.template_id::text = $1 AND ms.shop_id::text = $2 AND ms.rate = $3 AND ms.approved IS TRUE
              ORDER BY ms.submitted_at DESC LIMIT 1`,
            [String(m.template_id), String(m.shop_id), m.rate],
          );
          if (r.rows[0]) { sub = r.rows[0]; linkedBy = "inferred"; }
        }

        const approvedByName = m.approved_by_name || sub?.approved_by_name || null;
        const approvedAt = m.approved_at || sub?.approved_at || null;
        // No submission but an approver stamped at creation => created directly by an admin.
        const direct = !sub && !!m.approved_by;

        res.json({
          materialId: m.id,
          origin: sub ? "submission" : direct ? "direct" : "unknown",
          linkedBy,
          approvalStatus: m.approved === true ? "approved" : m.approved === false ? "rejected" : "pending",
          createdAt: m.created_at || null,
          submittedBy: sub ? (sub.submitted_by_name || null) : direct ? (m.approved_by_name || null) : null,
          submittedAt: sub ? (sub.submitted_at || null) : direct ? (m.created_at || null) : null,
          approvedBy: approvedByName,
          approvedAt,
        });
      } catch (err) {
        console.error("GET /api/materials/:id/approval-history error", err);
        res.status(500).json({ message: "failed to load approval history" });
      }
    }
  );

  // POST /api/admin/duplicates/materials/cleanup - Delete duplicates (keep oldest)
  app.post(
    "/api/admin/duplicates/materials/cleanup",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req, res) => {
      try {
        const { groups } = req.body; // Array of { ids: string[] }
        if (!groups || !Array.isArray(groups)) {
          return res.status(400).json({ message: "groups array is required" });
        }

        let totalDeleted = 0;
        for (const group of groups) {
          if (group.ids && group.ids.length > 1) {
            // Keep the first ID (oldest), delete the rest
            const toDelete = group.ids.slice(1);
            const deleteResult = await query(
              "DELETE FROM materials WHERE id = ANY($1)",
              [toDelete]
            );
            totalDeleted += deleteResult.rowCount || 0;
          }
        }

        res.json({ message: `Successfully cleaned up ${totalDeleted} duplicate items.` });
      } catch (err) {
        console.error("POST /api/admin/duplicates/materials/cleanup error", err);
        res.status(500).json({ message: "failed to cleanup duplicates" });
      }
    }
  );

  // POST /api/material-submissions/:id/reject - Reject a material submission
  app.post(
    "/api/material-submissions/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const reason = req.body?.reason || null;

        const result = await query(
          "UPDATE material_submissions SET approved = false, approval_reason = $2 WHERE id = $1 RETURNING *",
          [id, reason],
        );

        const submission = result.rows[0];

        // Generate BOM: Change Shop & Rate — the BOQ line was never touched
        // while the request was pending, so there's nothing to revert. Just
        // record the rejection; no supplier-facing email for this type.
        if (submission?.source === "generate_bom") {
          try {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason)
               VALUES ($1, $2, $3, $4, $5)`,
              [
                submission.boq_version_id,
                (req as any).user?.id,
                (req as any).user?.fullName || (req as any).user?.username,
                "Shop & Rate Change Rejected",
                JSON.stringify({
                  material_name: submission.material_name,
                  previous_shop_name: submission.previous_shop_name,
                  previous_rate: submission.previous_rate,
                  requested_shop_name: submission.requested_shop_name,
                  requested_rate: submission.rate,
                  rejected_by: (req as any).user?.fullName || (req as any).user?.username,
                  reason: reason || "No reason provided",
                  status: "rejected",
                }),
              ],
            );
          } catch (e) {
            console.warn("[POST /api/material-submissions/:id/reject] Failed to record generate_bom rejection history", e);
          }
          res.json({ submission });
          return;
        }

        // Notify the submitter by email that their material was rejected.
        if (submission) {
          try {
            const infoResult = await query(
              `SELECT mt.name as template_name, mt.code as template_code,
                      s.name as shop_name,
                      u.email as submitter_email,
                      u.display_name as submitter_name,
                      u.username as submitter_username
               FROM material_submissions ms
               LEFT JOIN material_templates mt ON ms.template_id = mt.id
               LEFT JOIN shops s ON ms.shop_id = s.id
               LEFT JOIN users u ON ms.submitted_by = u.id
               WHERE ms.id = $1`,
              [id],
            );
            const info = infoResult.rows[0];
            if (info?.submitter_email) {
              await sendMaterialSubmissionRejectedEmail(info.submitter_email, {
                recipientName: info.submitter_name || info.submitter_username,
                materialName: info.template_name || "Material",
                materialCode: info.template_code,
                shopName: info.shop_name,
                rate: submission.rate,
                unit: submission.unit,
                reason: reason || "No reason provided",
              });
            } else {
              console.warn(`[EMAIL] No submitter email found for material_submission ${id}; skipping rejection notification.`);
            }
          } catch (emailErr) {
            console.error("Failed to send material rejection email", emailErr);
            // Don't fail the request if the email fails to send
          }
        }

        res.json({ submission });
      } catch (err: any) {
        console.error("/api/material-submissions/:id/reject error", err);
        res
          .status(500)
          .json({ message: "failed to reject material submission" });
      }
    },
  );

  // GET /api/accumulated-products/:estimator_type (table removed)
  app.get("/api/accumulated-products/:estimator_type", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ data: [] });
  });

  // POST /api/accumulated-products/:estimator_type (table removed)
  app.post("/api/accumulated-products/:estimator_type", authMiddleware, async (_req: Request, res: Response) => {
    res.status(410).json({ message: "accumulated_products table has been removed" });
  });

  // ====== SYSTEM SETTINGS ROUTES ======
  app.get("/api/system-settings/:key", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { key } = req.params;
      const result = await query("SELECT value FROM system_settings WHERE key = $1", [key]);
      if (result.rows.length === 0) {
        // Default values if not found
        if (key === "bom_buttons_enabled") {
          return res.json({ value: "true" });
        }
        return res.status(404).json({ message: "Setting not found" });
      }
      res.json(result.rows[0]);
    } catch (err) {
      console.error("Failed to fetch system setting:", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  app.post("/api/system-settings", authMiddleware, requireRole("admin"), async (req: Request, res: Response) => {
    try {
      const { key, value } = req.body;
      if (!key || value === undefined) {
        return res.status(400).json({ message: "Key and value are required" });
      }

      const result = await query(
        "INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now() RETURNING *",
        [key, String(value)]
      );
      res.json(result.rows[0]);
    } catch (err) {
      console.error("Failed to update system setting:", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // ====== BOQ PROJECTS ROUTES ======

  // POST /api/boq-projects - Create a new BOQ project
  app.post(
    "/api/boq-projects",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { name, client, budget, location, client_address, gst_no, project_value, project_status } = req.body;
        console.log('/api/boq-projects POST body ->', { name, client, budget, location, client_address, gst_no, project_value, project_status });


        if (!name) {
          res.status(400).json({ message: "Project name is required" });
          return;
        }

        const projectId = `proj-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

        await query(
          `INSERT INTO boq_projects (id, name, client, budget, location, client_address, gst_no, project_value, project_status, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())`,
          [projectId, name.trim(), client || "", budget || "", location || null, client_address || null, gst_no || null, project_value || null, project_status || 'started', "draft"],
        );


        res.json({
          id: projectId,
          name: name.trim(),
          client: client || "",
          budget: budget || "",
          location: location || "",
          client_address: client_address || "",
          gst_no: gst_no || "",
          project_value: project_value || "",
          status: "draft",
        });
      } catch (err) {
        console.error("POST /api/boq-projects error", err);
        res.status(500).json({ message: "Failed to create project" });
      }
    },
  );

  // GET /api/boq-projects - List all BOQ projects
  app.get(
    "/api/boq-projects",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const user = (req as any).user;
        const { all } = req.query;
        let queryStr = `
          SELECT DISTINCT p.*, 
            v_bom.version_number as bom_version_number, v_bom.project_value as bom_version_price,
            v_boq.version_number as boq_version_number, v_boq.project_value as boq_version_price
          FROM boq_projects p
          LEFT JOIN (
            SELECT DISTINCT ON (project_id) project_id, version_number, project_value
            FROM boq_versions
            WHERE type = 'bom'
            ORDER BY project_id, 
              is_last_final DESC NULLS LAST, 
              (CASE WHEN status = 'approved' THEN 2 ELSE 1 END) DESC,
              version_number DESC
          ) v_bom ON p.id = v_bom.project_id
          LEFT JOIN (
            SELECT DISTINCT ON (project_id) project_id, version_number, project_value
            FROM boq_versions
            WHERE type = 'boq'
            ORDER BY project_id, 
              is_last_final DESC NULLS LAST, 
              (CASE WHEN status = 'approved' THEN 2 ELSE 1 END) DESC,
              version_number DESC
          ) v_boq ON p.id = v_boq.project_id
        `;
        const params: any[] = [];

        // Roles that bypass project-level access restrictions (see all projects)
        // Only vendors/suppliers are restricted to their assigned projects
        const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];

        // Only allow privileged roles to bypass project restrictions; vendors/suppliers are filtered
        if (privilegedRoles.includes(user?.role)) {
          // Privileged roles see all projects
        } else if (user?.role === 'supplier') {
          // Vendors see projects from:
          // 1. User project permissions (if assigned)
          // 2. Sketch plans where their shop has assigned items
          const shopRes = await query(
            "SELECT id FROM shops WHERE owner_id = $1",
            [user.id]
          );
          const shopIds = shopRes.rows.map((row: any) => row.id);

          if (shopIds.length > 0) {
            queryStr += ` WHERE p.id IN (
              SELECT DISTINCT project_id FROM user_project_permissions WHERE user_id = $1
              UNION
              SELECT DISTINCT sp.project_id FROM sketch_plans sp
              WHERE sp.id IN (
                SELECT DISTINCT plan_id FROM sketch_plan_items 
                WHERE assigned_vendor_id = ANY($2)
              )
            )`;
            params.push(user.id, shopIds);
          } else {
            queryStr += ` WHERE p.id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $1)`;
            params.push(user.id);
          }
        } else {
          queryStr += ` WHERE p.id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $1)`;
          params.push(user.id);
        }

        queryStr += ` ORDER BY p.created_at DESC`;
        const result = await query(queryStr, params);

        const archivedIds = await archiveService.getArchivedItemIds('boq_projects');
        const trashedIds = await archiveService.getTrashedItemIds('boq_projects');
        let filtered = (result.rows || []).filter(
          (r: any) => !archivedIds.includes(r.id) && !trashedIds.includes(r.id)
        );

        // Project/version monetary values are sensitive — only admins should
        // see them. Strip these fields at the API level (not just hide in the
        // UI) so they're never sent over the network to non-admin roles.
        if (user?.role !== 'admin') {
          filtered = filtered.map((r: any) => {
            const { bom_version_price, boq_version_price, ...rest } = r;
            return rest;
          });
        }

        res.json({ projects: filtered || [] });
      } catch (err) {
        console.error("GET /api/boq-projects error", err);
        res.status(500).json({ message: "Failed to fetch projects" });
      }
    },
  );

  // GET /api/boq-projects/metadata - Lightweight project list (id and name only)
  app.get(
    "/api/boq-projects/metadata",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const user = (req as any).user;
        let queryStr = `SELECT id, name FROM boq_projects`;
        const params: any[] = [];
        const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];

        if (!privilegedRoles.includes(user?.role)) {
          queryStr += ` WHERE id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $1)`;
          params.push(user.id);
        }

        queryStr += ` ORDER BY name ASC`;
        const result = await query(queryStr, params);

        const archivedIds = await archiveService.getArchivedItemIds('boq_projects');
        const trashedIds = await archiveService.getTrashedItemIds('boq_projects');
        const filtered = (result.rows || []).filter(
          (r: any) => !archivedIds.includes(r.id) && !trashedIds.includes(r.id)
        );

        res.json({ projects: filtered || [] });
      } catch (err) {
        console.error("GET /api/boq-projects/metadata error", err);
        res.status(500).json({ message: "Failed to fetch project metadata" });
      }
    }
  );

  // GET /api/boq-projects/:projectId - Get a specific project
  app.get(
    "/api/boq-projects/:projectId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;

        const result = await query(
          `SELECT id, name, client, budget, location, client_address, gst_no, project_value, status, created_at, updated_at FROM boq_projects WHERE id = $1`,
          [projectId],
        );

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Project not found" });
          return;
        }

        res.json(result.rows[0]);
      } catch (err) {
        console.error("GET /api/boq-projects/:projectId error", err);
        res.status(500).json({ message: "Failed to fetch project" });
      }
    },
  );

  // PUT /api/boq-projects/:projectId - Update project
  app.put(
    "/api/boq-projects/:projectId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;
        const { status, name, client, budget, location, client_address, gst_no, project_value } = req.body;

        const fields: string[] = [];
        const vals: any[] = [];
        let idx = 1;

        if (name !== undefined) {
          if (!name.trim()) {
            res.status(400).json({ message: "Project name cannot be empty" });
            return;
          }
          fields.push(`name = $${idx++}`);
          vals.push(name.trim());
        }

        if (status !== undefined) {
          if (!["draft", "submitted", "finalized"].includes(status)) {
            res.status(400).json({ message: "Invalid status" });
            return;
          }
          fields.push(`status = $${idx++}`);
          vals.push(status);
        }

        if (client !== undefined) {
          fields.push(`client = $${idx++}`);
          vals.push(client);
        }

        if (budget !== undefined) {
          fields.push(`budget = $${idx++}`);
          vals.push(budget);
        }

        if (location !== undefined) {
          fields.push(`location = $${idx++}`);
          vals.push(location);
        }

        if (client_address !== undefined) {
          fields.push(`client_address = $${idx++}`);
          vals.push(client_address);
        }

        if (gst_no !== undefined) {
          fields.push(`gst_no = $${idx++}`);
          vals.push(gst_no);
        }

        if (project_value !== undefined) {
          fields.push(`project_value = $${idx++}`);
          vals.push(project_value);
        }

        const { project_status } = req.body;
        if (project_status !== undefined) {
          const validStatuses = ['started', 'in_progress', 'hold', 'cancelled', 'closed', 'bom_stage', 'boq_stage', 'client_approval', 'work_in_execution', 'finance'];
          if (!validStatuses.includes(project_status)) {
            res.status(400).json({ message: 'Invalid project_status' });
            return;
          }
          fields.push(`project_status = $${idx++}`);
          vals.push(project_status);
        }

        if (fields.length > 0) {
          fields.push(`updated_at = NOW()`);
          vals.push(projectId);
          const q = `UPDATE boq_projects SET ${fields.join(", ")} WHERE id = $${idx}`;
          await query(q, vals);
        }

        res.json({ message: "Project updated" });
      } catch (err) {
        console.error("PUT /api/boq-projects/:projectId error", err);
        res.status(500).json({ message: "Failed to update project" });
      }
    },
  );

  // DELETE /api/boq-projects/:projectId - Delete a project
  app.delete(
    "/api/boq-projects/:projectId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;

        // First, delete all items related to this project
        await query(`DELETE FROM boq_items WHERE project_id = $1`, [projectId]);

        // Then delete all versions related to this project
        await query(`DELETE FROM boq_versions WHERE project_id = $1`, [projectId]);

        // Finally delete the project itself
        const result = await query(
          `DELETE FROM boq_projects WHERE id = $1`,
          [projectId],
        );

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Project not found" });
          return;
        }

        res.json({ message: "Project deleted successfully" });
      } catch (err) {
        console.error("DELETE /api/boq-projects/:projectId error", err);
        res.status(500).json({ message: "Failed to delete project" });
      }
    },
  );

  // GET /api/boq-projects/:projectId/items - Get all items, products and materials for site report
  app.get(
    "/api/boq-projects/:projectId/items",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;
        const allItems: any[] = [];
        const isGlobal = !projectId || projectId === 'global' || projectId === 'none' || projectId === 'undefined';

        console.log(`[DEBUG] Fetching items for project: ${projectId} (isGlobal: ${isGlobal})`);

        // 1. Get Project BOQ Items (Only if not global)
        if (!isGlobal) {
          const latestVersionResult = await query(
            `SELECT id FROM boq_versions 
             WHERE project_id = $1 
             ORDER BY version_number DESC LIMIT 1`,
            [projectId]
          );

          if (latestVersionResult.rows.length > 0) {
            const versionId = latestVersionResult.rows[0].id;
            const itemsResult = await query(
              `SELECT id, table_data FROM boq_items WHERE version_id = $1`,
              [versionId]
            );

            itemsResult.rows.forEach(row => {
              let tableData = row.table_data;
              if (typeof tableData === 'string') {
                try { tableData = JSON.parse(tableData); } catch (e) { return; }
              }

              if (tableData && tableData.step11_items && Array.isArray(tableData.step11_items)) {
                tableData.step11_items.forEach((item: any, index: number) => {
                  allItems.push({
                    id: `boq-${row.id}-${index}`,
                    itemName: item.itemName || item.item || item.name || "Unnamed Item",
                    category: "BOQ Item",
                    type: "item"
                  });
                });
              }
            });
          }
        }

        // 2. Get All Step11 Products
        const productsResult = await query("SELECT id, product_name, category_id FROM step11_products");
        productsResult.rows.forEach(p => {
          allItems.push({
            id: `prod-${p.id}`,
            itemName: p.product_name,
            category: p.category_id || "Product",
            type: "product"
          });
        });

        res.json({ items: allItems });
      } catch (err) {
        console.error("GET /api/boq-projects/:projectId/items error", err);
        res.status(500).json({ message: "Failed to fetch items" });
      }
    }
  );

  // ====== BOQ VERSIONS ROUTES ======

  // GET /api/boq-versions/:projectId - List all versions of a project
  app.get(
    "/api/boq-versions/:projectId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;

        // Ensure is_disabled column exists

        const { type, excludeApproved } = req.query;
        let q = `SELECT v.id, v.project_id, v.project_name, v.project_client, v.project_location, v.version_number, v.status, v.type, v.is_locked, v.is_last_final, v.is_disabled, v.is_boq_submission, v.last_template_snapshot, v.created_at, v.updated_at, v.category_order, v.source_version_id,
                 (CASE WHEN bsl.id IS NOT NULL THEN TRUE ELSE FALSE END) as linked,
                 bsl.sketch_plan_id as linked_sketch_plan_id
                 FROM boq_versions v
                 LEFT JOIN bom_sketch_links bsl ON v.id = bsl.bom_version_id AND bsl.is_active = TRUE
                 WHERE v.project_id = $1`;
        const params: any[] = [projectId];

        if (type) {
          q += ` AND v.type = $${params.length + 1}`;
          params.push(type as string);
        }

        if (excludeApproved === 'true') {
          q += ` AND v.status != 'approved'`;
        }

        q += ` ORDER BY v.version_number DESC`;

        const result = await query(q, params);

        const archivedIds = await archiveService.getArchivedItemIds('boq_versions');
        const trashedIds = await archiveService.getTrashedItemIds('boq_versions');
        const filtered = (result.rows || []).filter(
          (r: any) => !archivedIds.includes(r.id) && !trashedIds.includes(r.id)
        );

        res.json({ versions: filtered });
      } catch (err) {
        console.error("GET /api/boq-versions error", err);
        res.status(500).json({ message: "Failed to fetch versions" });
      }
    },
  );

  // POST /api/boq-versions - Create a new version
  app.post(
    "/api/boq-versions",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { project_id, copy_from_version, type = 'bom', link_bom_version_id } = req.body;

        if (!project_id) {
          res.status(400).json({ message: "project_id is required" });
          return;
        }

        // OPTIONAL (Finalize BOQ only): link the new BOQ version to a specific BOM version.
        // Without link_bom_version_id nothing below changes, so BOM-side creation and every
        // existing caller behave exactly as before.
        let linkedBomId: string | null = null;
        let linkedBomItemIds: Set<string> | null = null;
        // AUTOMATIC: when a BOQ is created from an existing BOQ that is linked to a BOM version
        // (e.g. BOM V2), the new BOQ keeps that same BOM link.
        let effectiveLinkId: any = link_bom_version_id || null;
        if (!effectiveLinkId && type === "boq" && copy_from_version) {
          const src = (await query(`SELECT type, source_version_id FROM boq_versions WHERE id = $1 AND project_id = $2`, [copy_from_version, project_id])).rows[0];
          if (src && src.type === "boq" && src.source_version_id) {
            const sb = (await query(`SELECT id FROM boq_versions WHERE id = $1 AND project_id = $2 AND type = 'bom'`, [src.source_version_id, project_id])).rows[0];
            if (sb) effectiveLinkId = sb.id;
          }
        }
        if (effectiveLinkId) {
          if (type !== "boq") {
            res.status(400).json({ message: "link_bom_version_id is only allowed when creating a BOQ version" });
            return;
          }
          const lb = await query(`SELECT id, project_id, type FROM boq_versions WHERE id = $1`, [effectiveLinkId]);
          const lbv = lb.rows[0];
          if (!lbv || lbv.type !== "bom" || String(lbv.project_id) !== String(project_id)) {
            res.status(400).json({ message: "The selected BOM version does not belong to this project." });
            return;
          }
          linkedBomId = lbv.id;
          linkedBomItemIds = new Set((await query(`SELECT id FROM boq_items WHERE version_id = $1`, [lbv.id])).rows.map((r: any) => r.id));
        }

        // Get next version number for this type
        const versionResult = await query(
          `SELECT MAX(version_number) as max_version FROM boq_versions WHERE project_id = $1 AND type = $2`,
          [project_id, type],
        );

        const nextVersion = (versionResult.rows[0]?.max_version || 0) + 1;
        const versionId = `ver-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

        // Fetch project name/client/location so we can store them on the version
        let projectName: string | null = null;
        let projectClient: string | null = null;
        let projectLocation: string | null = null;
        let projectClientAddress: string | null = null;
        let projectGstNo: string | null = null;
        let projectVal: string | null = null;
        try {
          const proj = await query(`SELECT name, client, location, client_address, gst_no, project_value FROM boq_projects WHERE id = $1`, [project_id]);
          projectName = proj.rows[0]?.name ?? null;
          projectClient = proj.rows[0]?.client ?? null;
          projectLocation = proj.rows[0]?.location ?? null;
          projectClientAddress = proj.rows[0]?.client_address ?? null;
          projectGstNo = proj.rows[0]?.gst_no ?? null;
          projectVal = proj.rows[0]?.project_value ?? null;
        } catch (err) {
          // non-fatal: proceed with nulls if lookup fails
          console.warn("[db] Could not fetch project name/client/location etc:", (err as any)?.message || err);
        }


        // Create new version (store project name, client, location for easier querying/version display)
        // Also copy column_config and category_order from previous version if expanding from one
        let initialColumnConfig = null;
        let initialCategoryOrder = null;
        let initialTemplateSnapshot = null;
        if (copy_from_version) {
          const prevVer = await query("SELECT column_config, category_order, last_template_snapshot FROM boq_versions WHERE id = $1", [copy_from_version]);
          if (prevVer.rows.length > 0) {
            initialColumnConfig = prevVer.rows[0].column_config;
            initialCategoryOrder = prevVer.rows[0].category_order;
            initialTemplateSnapshot = prevVer.rows[0].last_template_snapshot;
          }
        }

        await query(
          `INSERT INTO boq_versions (id, project_id, project_name, project_client, project_location, project_client_address, project_gst_no, project_value, version_number, status, type, column_config, category_order, last_template_snapshot, is_locked, source_version_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, FALSE, $15, NOW(), NOW())`,
          [versionId, project_id, projectName, projectClient, projectLocation, projectClientAddress, projectGstNo, projectVal, nextVersion, "draft", type, initialColumnConfig, initialCategoryOrder ? JSON.stringify(initialCategoryOrder) : null, initialTemplateSnapshot ? (typeof initialTemplateSnapshot === 'string' ? initialTemplateSnapshot : JSON.stringify(initialTemplateSnapshot)) : null, linkedBomId || copy_from_version || null],
        );


        // Copy items from previous version if requested
        if (copy_from_version) {
          // Fetch items for this version specifically, and only active (user_added) ones.
          // Previously this required user_added = true exactly, which silently excluded
          // any legitimate item whose flag ended up NULL instead of true (e.g. older rows
          // inserted before the column had a default). Now NULL is treated the same as
          // true — only rows explicitly marked false (genuinely not user-added) are
          // excluded — so every real BOM item makes it across to the new BOQ version.
          // Also ensuring items actually belong to this project for data integrity
          const itemsResult = await query(
            `SELECT * FROM boq_items 
             WHERE version_id = $1 
             AND user_added IS NOT FALSE
             ORDER BY sort_order ASC, created_at ASC`,
            [copy_from_version],
          );

          const archivedIds = await archiveService.getArchivedItemIds('boq_items');
          const trashedIds = await archiveService.getTrashedItemIds('boq_items');

          // NOTE: this used to skip any item whose table_data was byte-identical to one
          // already copied in this loop, treating it as a "duplicate". That silently
          // dropped genuinely separate line items — e.g. the same product added twice
          // with the same qty/rate, which is a normal thing to do — losing real data and
          // causing item counts (and totals) to differ between the BOM and the BOQ. Every
          // BOM item is now copied across 1:1, with its table_data (qty, rate, every
          // value) unchanged, so nothing is skipped, rounded, or recalculated here.
          for (const item of itemsResult.rows) {
            // Skip archived or trashed items
            if (archivedIds.includes(item.id) || trashedIds.includes(item.id)) continue;

            const newItemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${Math.random().toString(36).substr(2, 9)}`;
            await query(
              `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, sort_order, user_added, computed_value, copied_from_item_id, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
              [
                newItemId,
                project_id,
                item.estimator,
                item.table_data,
                versionId,
                item.sort_order,
                item.user_added ?? true,
                item.computed_value ?? 0,
                // When linked to a BOM version, keep the item's BOM lineage so "Sync from BOM"
                // later recognises it and does not add it a second time.
                linkedBomItemIds && item.copied_from_item_id && linkedBomItemIds.has(item.copied_from_item_id) ? item.copied_from_item_id : item.id,
              ],
            );
          }
        }

        // A BOM version copied from a BOM version that is linked to a sketch plan takes over
        // that link (one active link per plan stays true) and the copied items are re-mapped.
        // Versions copied from unlinked versions, and BOQ versions, are not touched.
        if (type === "bom" && copy_from_version) {
          await bomSketchSync.carryLinkToClonedVersion(versionId, copy_from_version, (req as any).user?.id);
        }

        // Recalculate project value for the project (it now has a new latest version)
        await recalculateProjectValue(project_id, versionId);

        res.json({
          id: versionId,
          project_id,
          version_number: nextVersion,
          status: "draft",
          type,
        });
      } catch (err) {
        console.error("POST /api/boq-versions error", err);
        res.status(500).json({ message: "Failed to create version" });
      }
    },
  );

  // POST /api/boq-versions/:id/sync-from-bom - Append items that exist in a BOM
  // version but are missing from this (already-created) BOQ version, WITHOUT
  // touching, editing, or removing any item already present in the BOQ version.
  // This does not re-run the original copy_from_version snapshot; it only adds
  // the delta, so existing pricing/column edits on the BOQ draft are preserved.
  app.post(
    "/api/boq-versions/:id/sync-from-bom",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id: targetVersionId } = req.params;
        const { bom_version_id } = req.body;

        if (!bom_version_id) {
          res.status(400).json({ message: "bom_version_id is required" });
          return;
        }

        // Validate both versions exist and belong to the same project
        const [targetVerRes, bomVerRes] = await Promise.all([
          query(`SELECT id, project_id, type, status, is_locked, source_version_id FROM boq_versions WHERE id = $1`, [targetVersionId]),
          query(`SELECT id, project_id, type, status, is_locked FROM boq_versions WHERE id = $1`, [bom_version_id]),
        ]);
        const targetVer = targetVerRes.rows[0];
        const bomVer = bomVerRes.rows[0];

        if (!targetVer) {
          res.status(404).json({ message: "Target BOQ version not found" });
          return;
        }
        if (!bomVer) {
          res.status(404).json({ message: "Source BOM version not found" });
          return;
        }
        if (targetVer.project_id !== bomVer.project_id) {
          res.status(400).json({ message: "Versions belong to different projects" });
          return;
        }

        // Isolation guards. Syncing only makes sense BOM -> BOQ; without these a
        // BOQ could be "synced" from another BOQ (v2 from v1) or a BOM could be
        // overwritten, and a BOQ that was already locked / sent to the client
        // could be silently rewritten just by opening it.
        if (targetVer.type !== "boq") {
          res.status(400).json({ message: "Sync from BOM is only allowed into a BOQ version" });
          return;
        }
        if (bomVer.type !== "bom") {
          res.status(400).json({ message: "Sync source must be a BOM version" });
          return;
        }
        if (isVersionFrozen(targetVer)) {
          res.status(409).json({
            message: "This BOQ version is locked. Sync from BOM is disabled for locked, submitted or approved versions.",
            code: "VERSION_LOCKED",
          });
          return;
        }

        // Single-source rule: a BOQ created from BOM Vx may only sync from BOM Vx.
        // (If its source is not a BOM — e.g. a BOQ cloned from another BOQ — or is
        // unknown, behaviour is unchanged.)
        if (targetVer.source_version_id && targetVer.source_version_id !== bom_version_id) {
          const srcVerRes = await query(`SELECT id, type, version_number FROM boq_versions WHERE id = $1`, [targetVer.source_version_id]);
          const srcVer = srcVerRes.rows[0];
          if (srcVer && srcVer.type === "bom") {
            res.status(409).json({
              message: `This BOQ was created from BOM V${srcVer.version_number} and can only sync from that version.`,
              code: "SOURCE_MISMATCH",
              source_version_id: srcVer.id,
            });
            return;
          }
        }

        const archivedIds = await archiveService.getArchivedItemIds('boq_items');
        const trashedIds = await archiveService.getTrashedItemIds('boq_items');

        // Source: current items in the BOM version.
        // Same fix as copy_from_version above: NULL user_added is treated the same as
        // true, so a legitimate item never gets silently excluded from syncing.
        const bomItemsResult = await query(
          `SELECT * FROM boq_items
           WHERE version_id = $1
           AND user_added IS NOT FALSE
           ORDER BY sort_order ASC, created_at ASC`,
          [bom_version_id],
        );

        // Existing: items already in the target BOQ version (any status,
        // so we correctly detect prior copies and avoid re-adding them)
        const existingItemsResult = await query(
          `SELECT id, table_data, copied_from_item_id, sort_order FROM boq_items
           WHERE version_id = $1`,
          [targetVersionId],
        );

        // Track what's already covered in the target version, by original item id.
        // This alone is exact and sufficient to prevent re-adding a row that was
        // already synced in. The previous content-based fallback check (comparing
        // table_data JSON) was removed — it silently skipped genuinely separate BOM
        // items that happened to share identical qty/rate/description (e.g. the same
        // product added twice on purpose), which lost real items and caused the BOM
        // and BOQ item counts/totals to mismatch.
        const alreadyCopiedFromIds = new Set<string>();
        let maxSortOrder = 0;
        for (const row of existingItemsResult.rows) {
          if (row.copied_from_item_id) alreadyCopiedFromIds.add(row.copied_from_item_id);
          if (typeof row.sort_order === "number" && row.sort_order > maxSortOrder) {
            maxSortOrder = row.sort_order;
          }
        }

        // Full membership of this BOM version (every id it has ever had, including
        // items later deleted/archived from the BOM) vs. the "live" subset (still
        // present and not archived/trashed). Anything a target item was copied from
        // that belongs to this BOM version but has fallen out of the live set has
        // since been removed from the BOM — the copy on the BOQ side is stale.
        const allBomVersionItemIdsRes = await query(
          `SELECT id FROM boq_items WHERE version_id = $1`,
          [bom_version_id],
        );
        const allBomVersionItemIds = new Set(allBomVersionItemIdsRes.rows.map((r: any) => r.id));
        const liveBomItemIds = new Set(
          bomItemsResult.rows
            .map((r: any) => r.id)
            .filter((id: string) => !archivedIds.includes(id) && !trashedIds.includes(id)),
        );

        const removedItems: { id: string; name: string }[] = [];
        for (const row of existingItemsResult.rows) {
          const srcId = row.copied_from_item_id;
          if (!srcId) continue; // not synced from this BOM, e.g. added directly on the BOQ side
          if (!allBomVersionItemIds.has(srcId)) continue; // came from a different BOM version, leave alone
          if (liveBomItemIds.has(srcId)) continue; // source item is still live, nothing to do
          if (archivedIds.includes(row.id) || trashedIds.includes(row.id)) continue; // already archived

          const fullItemRes = await query(`SELECT * FROM boq_items WHERE id = $1`, [row.id]);
          if (fullItemRes.rows.length === 0) continue;
          await archiveService.archiveItem("boq_items", row.id, fullItemRes.rows[0]);

          let td = row.table_data;
          if (typeof td === "string") { try { td = JSON.parse(td); } catch { td = {}; } }
          const removedName = td?.product_name || td?.item || td?.name || "Unknown Item";
          removedItems.push({ id: row.id, name: removedName });
        }

        if (removedItems.length > 0) {
          const userObj = (req.user as any) || {};
          for (const removed of removedItems) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
              [targetVersionId, userObj.id || 'system', userObj.fullName || userObj.username || 'System', 'AUTO_REMOVED_FROM_BOM', removed.id, removed.name],
            );
          }
        }

        const addedItems: { id: string; name: string }[] = [];
        const updatedItems: { id: string; name: string }[] = [];
        let skippedCount = 0;
        let nextSortOrder = maxSortOrder + 1;

        // Map source BOM item id -> its existing target row, so items already
        // synced in can be checked for field changes (qty/unit/name/etc.)
        // instead of just being left alone.
        const existingByCopiedFrom = new Map<string, any>();
        for (const row of existingItemsResult.rows) {
          if (row.copied_from_item_id) existingByCopiedFrom.set(row.copied_from_item_id, row);
        }
        const SYNCED_FIELDS = ['targetRequiredQty', 'requiredUnitType', 'product_name', 'category', 'remarks'];

        for (const item of bomItemsResult.rows) {
          // Skip archived/trashed source items
          if (archivedIds.includes(item.id) || trashedIds.includes(item.id)) continue;

          // Already synced into this BOQ version before -> check for field
          // changes (qty, unit, name, category, remarks, and line-level rates/lines)
          // and update in place instead of re-adding. Never touches override/margin/
          // finalize_* — same rule as syncBomVersionChangesToLinkedBoqs.
          if (alreadyCopiedFromIds.has(item.id)) {
            skippedCount++;
            const targetRow = existingByCopiedFrom.get(item.id);
            if (targetRow && !archivedIds.includes(targetRow.id) && !trashedIds.includes(targetRow.id)) {
              let sourceTd = item.table_data;
              if (typeof sourceTd === 'string') { try { sourceTd = JSON.parse(sourceTd); } catch { sourceTd = {}; } }
              let targetTd = targetRow.table_data;
              if (typeof targetTd === 'string') { try { targetTd = JSON.parse(targetTd); } catch { targetTd = {}; } }

              const changedFields: { field: string; old_value: any; new_value: any }[] = [];
              const newTd = { ...targetTd };
              for (const field of SYNCED_FIELDS) {
                if (sourceTd?.[field] === undefined) continue;
                if (JSON.stringify(targetTd?.[field]) !== JSON.stringify(sourceTd[field])) {
                  changedFields.push({ field, old_value: targetTd?.[field], new_value: sourceTd[field] });
                  newTd[field] = sourceTd[field];
                }
              }

              // Line-level data (rates, lines, recipe basis) — updates THIS already-linked
              // row in place (no insert), so it cannot create a duplicate.
              const lineKeysChanged = applyLineSyncFromBom(sourceTd, newTd);
              if (lineKeysChanged.length > 0) {
                const d = diffLinesForHistory(targetTd, newTd);
                changedFields.push({ field: "lines", old_value: d.oldBrief, new_value: d.newBrief });
                // Drop the cached total so it is recomputed from the new lines.
                delete newTd.frontend_computed_value;
              }

              if (changedFields.length > 0) {
                newTd.bom_synced_at = new Date().toISOString();
                if (lineKeysChanged.length > 0) {
                  await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(newTd), computeItemValue(newTd), targetRow.id]);
                } else {
                  await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(newTd), targetRow.id]);
                }
                const updatedName = newTd.product_name || newTd.item || newTd.name || "Unknown Item";
                updatedItems.push({ id: targetRow.id, name: updatedName });

                const userObj = (req.user as any) || {};
                for (const chg of changedFields) {
                  await query(
                    `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name, field_name, old_value, new_value, created_at)
                     VALUES ($1, $2, $3, 'AUTO_SYNCED_FROM_BOM', $4, $5, $6, $7, $8, NOW())`,
                    [targetVersionId, userObj.id || 'system', userObj.fullName || userObj.username || 'System', targetRow.id, updatedName, chg.field, JSON.stringify(chg.old_value), JSON.stringify(chg.new_value)],
                  );
                }
              }
            }
            continue;
          }

          const newItemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${Math.random().toString(36).substr(2, 9)}`;

          // Mark this row as having arrived via a post-creation BOM sync
          // (as opposed to the original bulk copy done when the BOQ version
          // was first created via copy_from_version). The client uses this
          // flag — NOT copied_from_item_id, which every initially-copied
          // item also has — to highlight only genuinely new rows.
          let syncedTableData: any = item.table_data;
          try {
            syncedTableData = typeof item.table_data === 'string' ? JSON.parse(item.table_data) : item.table_data;
            syncedTableData = { ...(syncedTableData || {}), synced_from_bom_at: new Date().toISOString() };
          } catch {
            syncedTableData = item.table_data;
          }

          await query(
            `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, sort_order, user_added, computed_value, copied_from_item_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
            [
              newItemId,
              targetVer.project_id,
              item.estimator,
              syncedTableData,
              targetVersionId,
              nextSortOrder++,
              item.user_added ?? true,
              item.computed_value ?? 0,
              item.id,
            ],
          );

          let td = item.table_data;
          if (typeof td === "string") { try { td = JSON.parse(td); } catch { td = {}; } }
          const itemName = td?.product_name || td?.item || td?.name || td?.category_name || item.estimator || "Unknown Item";
          addedItems.push({ id: newItemId, name: itemName });
        }

        // Recalculate project value for the target version (existing items
        // are untouched; this only accounts for the newly appended ones)
        await recalculateProjectValue(targetVer.project_id, targetVersionId);

        if (addedItems.length > 0) {
          const userObj = (req.user as any) || {};
          for (const added of addedItems) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
              [targetVersionId, userObj.id || 'system', userObj.fullName || userObj.username || 'System', 'SYNCED_FROM_BOM', added.id, added.name],
            );
          }
        }

        res.json({
          message: `Synced ${addedItems.length} new item(s) from BOM. ${updatedItems.length} item(s) updated. ${removedItems.length} stale item(s) removed.`,
          added_count: addedItems.length,
          updated_count: updatedItems.length,
          skipped_count: skippedCount,
          removed_count: removedItems.length,
          added_items: addedItems,
          updated_items: updatedItems,
          removed_items: removedItems,
        });
      } catch (err) {
        console.error("POST /api/boq-versions/:id/sync-from-bom error", err);
        res.status(500).json({ message: "Failed to sync items from BOM" });
      }
    },
  );

  // POST /api/boq-versions/:id/make-final - Manually mark a version as the final one
  app.post("/api/boq-versions/:id/make-final", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { budget, revenue } = req.body; // Expecting calculated totals from frontend

      const vResp = await query("SELECT project_id, type FROM boq_versions WHERE id = $1", [id]);

      if (vResp.rows.length === 0) {
        return res.status(404).json({ message: "Version not found" });
      }

      const { project_id, type } = vResp.rows[0];

      // 1. Clear existing final flag for this project/type
      await query("UPDATE boq_versions SET is_last_final = FALSE WHERE project_id = $1 AND type = $2", [project_id, type]);

      // 2. Set this one as final and save snapshots if provided
      let updateSql = "UPDATE boq_versions SET is_last_final = TRUE";
      const params: any[] = [id];

      if (budget !== undefined && revenue !== undefined) {
        const profit = revenue - budget;
        const margin = revenue !== 0 ? (profit / revenue) * 100 : 0;
        updateSql += ", final_budget = $2, final_revenue = $3, final_profit = $4, final_margin = $5";
        params.push(budget, revenue, profit, margin);
      }

      updateSql += " WHERE id = $1";
      const updateRes = await query(updateSql, params);
      console.log(`[make-final] Set version ${id} to is_last_final=TRUE. Snapshot: budget=${budget}, revenue=${revenue}`);

      // 3. Sync the project price to this new final version
      await recalculateProjectValue(project_id, id);

      res.json({ message: "Version set as final" });
    } catch (err) {
      console.error("[make-final] Error:", err);
      res.status(500).json({ message: "Failed to mark as final" });
    }
  });

  // GET /api/projects/compare - Compare multiple projects side-by-side
  app.get("/api/projects/compare", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { ids } = req.query;
      if (!ids || typeof ids !== "string") {
        return res.status(400).json({ message: "Comma-separated project 'ids' query parameter is required" });
      }

      const projectIds = ids.split(",").map(id => id.trim()).filter(Boolean);
      if (projectIds.length === 0) {
        return res.status(400).json({ message: "No valid project IDs provided" });
      }

      const comparisonResults = [];

      for (const projectId of projectIds) {
        // 1. Get Project
        const projectRes = await query("SELECT * FROM boq_projects WHERE id = $1", [projectId]);
        if (projectRes.rows.length === 0) continue;
        const project = projectRes.rows[0];

        // 2. Get Final Version (or fallback to latest version)
        const finalVerRes = await query(
          `SELECT * FROM boq_versions WHERE project_id = $1 AND is_last_final = TRUE 
           ORDER BY CASE WHEN type = 'boq' THEN 1 ELSE 2 END ASC LIMIT 1`,
          [projectId]
        );
        let selectedVersion = finalVerRes.rows[0];
        if (!selectedVersion) {
          const latestVerRes = await query(
            `SELECT * FROM boq_versions WHERE project_id = $1 ORDER BY version_number DESC LIMIT 1`,
            [projectId]
          );
          selectedVersion = latestVerRes.rows[0];
        }

        // 3. Get Version List & Counts
        const allVersionsRes = await query(
          "SELECT id, version_number, type, status, is_last_final, created_at, updated_at FROM boq_versions WHERE project_id = $1 ORDER BY version_number DESC",
          [projectId]
        );
        const versions = allVersionsRes.rows;
        const versionCount = versions.length;

        // 4. Summarize Items and financials
        let categoryBreakdown: any[] = [];
        let split = { material: 0, labour: 0, supply: 0, install: 0 };
        let itemCount = 0;
        let items: any[] = [];
        let baseTotal = 0;
        let grandTotal = 0;
        let margin = 0;
        let profit = 0;
        let tax = 0;
        let discount = 0;
        let financePercent = 0;

        if (selectedVersion) {
          const itemsRes = await query(
            "SELECT id, estimator, table_data FROM boq_items WHERE version_id = $1",
            [selectedVersion.id]
          );
          const rawItems = itemsRes.rows;
          itemCount = rawItems.length;

          const categories: Record<string, { budget: number, revenue: number }> = {};

          rawItems.forEach(item => {
            let td = item.table_data;
            if (typeof td === 'string') {
              try { td = JSON.parse(td); } catch (e) { return; }
            }
            if (!td) return;

            const catName = td.category || 'Uncategorized';
            if (!categories[catName]) categories[catName] = { budget: 0, revenue: 0 };

            const itemBudget = Number(td.total_budget || td.internal_cost || 0);
            const itemRevenue = Number(td.total_revenue || td.project_value || 0);

            categories[catName].budget += itemBudget;
            categories[catName].revenue += itemRevenue;

            baseTotal += itemBudget;
            grandTotal += itemRevenue;

            // Extract item rates and details for side-by-side product comparison
            const currentStep11 = Array.isArray(td.step11_items) ? td.step11_items : [];
            const derivedName = td.product_name || item.estimator || "—";
            const productName = (derivedName === "Manual Product" || derivedName === "Manual" || item.estimator === "manual_product" || item.estimator === "Manual")
              ? (currentStep11[0]?.title || currentStep11[0]?.description || derivedName)
              : derivedName;

            const isLumpSum = td.is_lump_sum === true || (String(td.finalize_unit || "").toLowerCase() === 'ls');
            const displayQty = td.finalize_qty !== undefined && td.finalize_qty !== null
              ? parseFloat(String(td.finalize_qty)) || 0
              : (currentStep11[0]?.qty || 0);

            const effectiveQty = isLumpSum ? 1 : displayQty;
            const rate = effectiveQty > 0 ? itemRevenue / effectiveQty : itemRevenue;

            items.push({
              productName,
              category: td.category || "General",
              unit: td.finalize_unit || "nos",
              qty: effectiveQty,
              rate: rate,
              total: itemRevenue,
              budget: itemBudget
            });

            // Calculate splits (Material vs Labour)
            const lines = Array.isArray(td.materialLines) ? td.materialLines : currentStep11;
            const scalingFactor = Number(td.targetRequiredQty || 1);

            lines.forEach((l: any) => {
              const rawQty = Number(l.roundOff || l.qty || l.requiredQty || l.quantity || 0);
              const qty = td.materialLines ? (rawQty * scalingFactor) : rawQty;
              const sRate = Number(l.supplyRate || l.supply_rate || l.rate || 0);
              const iRate = Number(l.installRate || l.install_rate || l.labour_rate || 0);

              split.material += qty * sRate;
              split.labour += qty * iRate;
              split.supply += qty * sRate;
              split.install += qty * iRate;
            });

            if (lines.length === 0 && itemBudget > 0) {
              split.material += itemBudget;
            }

            // Extract override details, tax, discount from table_data if they exist
            if (td.finalize_tax) tax += Number(td.finalize_tax);
            if (td.finalize_discount) discount += Number(td.finalize_discount);
            if (td.finalize_finance_percent) financePercent = Number(td.finalize_finance_percent);
          });

          profit = grandTotal - baseTotal;
          margin = grandTotal !== 0 ? (profit / grandTotal) * 100 : 0;

          categoryBreakdown = Object.entries(categories).map(([name, vals]) => {
            const p = vals.revenue - vals.budget;
            const m = vals.revenue !== 0 ? (p / vals.revenue) * 100 : 0;
            return {
              name,
              budget: vals.budget,
              revenue: vals.revenue,
              profit: p,
              margin: m
            };
          }).sort((a, b) => b.revenue - a.revenue);
        }

        comparisonResults.push({
          project,
          versionCount,
          selectedVersion,
          versions,
          financials: {
            baseTotal,
            grandTotal,
            profit,
            margin,
            materialCost: split.material,
            labourCost: split.labour,
            itemCount,
            tax,
            discount,
            financePercent
          },
          categoryBreakdown,
          items
        });
      }

      res.json({ projects: comparisonResults });
    } catch (err) {
      console.error("GET /api/projects/compare error:", err);
      res.status(500).json({ message: "Failed to load project comparison data" });
    }
  });

  app.get("/api/projects/:id/final-profitability", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const result = await query(
        `SELECT id, version_number, type, final_budget as "budgetValue", 
                final_revenue as "revenueValue", final_profit as "profitValue", 
                final_margin as "margin"
         FROM boq_versions 
         WHERE project_id = $1 AND is_last_final = TRUE
         ORDER BY CASE WHEN type = 'boq' THEN 1 ELSE 2 END ASC
         LIMIT 1`,
        [id]
      );

      if (result.rows.length === 0) {
        // Fallback: return the latest version that has financial data synced from the frontend
        const fallback = await query(
          `SELECT id, version_number, type, final_budget as "budgetValue", 
                  final_revenue as "revenueValue", final_profit as "profitValue", 
                  final_margin as "margin"
           FROM boq_versions 
           WHERE project_id = $1 AND final_revenue IS NOT NULL
           ORDER BY CASE WHEN type = 'boq' THEN 1 ELSE 2 END ASC, version_number DESC
           LIMIT 1`,
          [id]
        );
        if (fallback.rows.length === 0) return res.json(null);
        return res.json(fallback.rows[0]);
      }

      res.json(result.rows[0]);
    } catch (err) {
      console.error("GET /api/projects/:id/final-profitability error", err);
      res.status(500).json({ message: "Failed to fetch profitability data" });
    }
  });

  app.get("/api/projects/:id/management-report", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      // 1. Get Project
      const projectRes = await query("SELECT * FROM boq_projects WHERE id = $1", [id]);
      if (projectRes.rows.length === 0) return res.status(404).json({ message: "Project not found" });
      const project = projectRes.rows[0];

      // 2. Get Final Version
      const finalVerRes = await query(
        `SELECT * FROM boq_versions WHERE project_id = $1 AND is_last_final = TRUE 
         ORDER BY CASE WHEN type = 'boq' THEN 1 ELSE 2 END ASC LIMIT 1`,
        [id]
      );
      const finalVersion = finalVerRes.rows[0];

      // 3. Get All Versions
      const allVersionsRes = await query("SELECT * FROM boq_versions WHERE project_id = $1 ORDER BY version_number DESC", [id]);
      const versions = allVersionsRes.rows;

      // 4. Aggregates from Final Version Items
      let categoryBreakdown: any[] = [];
      let split = { material: 0, labour: 0, supply: 0, install: 0 };
      let topCategories: any[] = [];

      if (finalVersion) {
        const itemsRes = await query("SELECT table_data FROM boq_items WHERE version_id = $1", [finalVersion.id]);
        const items = itemsRes.rows;

        const categories: Record<string, { budget: number, revenue: number }> = {};

        items.forEach(item => {
          const td = typeof item.table_data === 'string' ? JSON.parse(item.table_data) : item.table_data;
          const catName = td.category || 'Uncategorized';
          if (!categories[catName]) categories[catName] = { budget: 0, revenue: 0 };

          const itemBudget = Number(td.total_budget || td.internal_cost || 0);
          const itemRevenue = Number(td.total_revenue || td.project_value || 0);

          categories[catName].budget += itemBudget;
          categories[catName].revenue += itemRevenue;

          // Calculate splits (Material vs Labour)
          // We use the same logic as the BOQ engine to identify cost components
          const lines = Array.isArray(td.materialLines) ? td.materialLines :
            Array.isArray(td.step11_items) ? td.step11_items : [];

          const scalingFactor = Number(td.targetRequiredQty || 1);

          lines.forEach((l: any) => {
            // Handle different property names for Qty and Rates
            const rawQty = Number(l.roundOff || l.qty || l.requiredQty || l.quantity || 0);
            const qty = td.materialLines ? (rawQty * scalingFactor) : rawQty;

            const sRate = Number(l.supplyRate || l.supply_rate || l.rate || 0);
            const iRate = Number(l.installRate || l.install_rate || l.labour_rate || 0);

            split.material += qty * sRate;
            split.labour += qty * iRate;

            split.supply += qty * sRate;
            split.install += qty * iRate;
          });

          // If no line-level data was found but we have a total_budget, 
          // we'll try to use the item-level internal cost if possible
          if (lines.length === 0 && itemBudget > 0) {
            // Fallback: If we can't find a split, assume it's mostly material
            split.material += itemBudget;
          }
        });

        categoryBreakdown = Object.entries(categories).map(([name, vals]) => {
          const profit = vals.revenue - vals.budget;
          const margin = vals.revenue !== 0 ? (profit / vals.revenue) * 100 : 0;
          return {
            name,
            budget: vals.budget,
            revenue: vals.revenue,
            profit,
            margin
          };
        }).sort((a, b) => b.revenue - a.revenue);

        topCategories = categoryBreakdown.slice(0, 5);
      }

      res.json({
        project,
        finalVersion,
        versions,
        categoryBreakdown,
        split,
        topCategories
      });
    } catch (err) {
      console.error("[management-report] Error:", err);
      res.status(500).json({ message: "Failed to generate management report data" });
    }
  });

  // POST /api/boq-versions/:versionId/save-edits - Batch save edits for BOQ items in a version
  app.post(
    "/api/boq-versions/:versionId/save-edits",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const { editedFields } = req.body;

        if (!editedFields || Object.keys(editedFields).length === 0) {
          return res.json({ message: "No edits to save" });
        }

        console.log(`Saving edits for version ${versionId}:`, Object.keys(editedFields));

        // Edits made directly in a BOQ are remembered per line (boq_edited) so a later
        // BOM -> BOQ sync does not overwrite them. BOM-side edits are never marked.
        const editedVerTypeRes = await query(`SELECT type FROM boq_versions WHERE id = $1`, [versionId]);
        const isBoqVersion = editedVerTypeRes.rows[0]?.type === "boq";

        // Group edits by boqItemId and type
        const editsByItem: Record<string, { engine: Record<number, any>, manual: Record<number, any> }> = {};
        for (const [key, fields] of Object.entries(editedFields)) {
          const parts = key.split("-");
          if (parts.length < 3) {
            console.warn(`[save-edits] Invalid edit key format: ${key}`);
            continue;
          }

          const itemIdxStr = parts[parts.length - 1];
          const itemIdx = parseInt(itemIdxStr, 10);

          let type = parts[parts.length - 2];
          let boqItemId = "";

          if (type === "engine" || type === "manual") {
            boqItemId = parts.slice(0, parts.length - 2).join("-");
          } else {
            type = "manual"; // non-engine products store items in step11_items, so treat as manual
            boqItemId = parts.slice(0, parts.length - 1).join("-");
          }

          if (!editsByItem[boqItemId]) editsByItem[boqItemId] = { engine: {}, manual: {} };

          if (type === "engine") {
            editsByItem[boqItemId].engine[itemIdx] = fields;
          } else {
            editsByItem[boqItemId].manual[itemIdx] = fields;
          }
        }

        console.log("Grouped edits by BOQ Item ID:", Object.keys(editsByItem));

        // Process each BOQ item that has edits
        let totalItemsUpdated = 0;
        const updatedRows: any[] = [];

        for (const [boqItemId, types] of Object.entries(editsByItem)) {
          console.log(`Processing edits for BOQ Item ID: ${boqItemId}`);

          // Fetch existing item
          const result = await query(
            `SELECT table_data FROM boq_items WHERE id = $1`,
            [boqItemId]
          );

          if (result.rows.length === 0) {
            console.warn(`BOQ item ${boqItemId} NOT FOUND in version ${versionId}`);
            continue;
          }

          let tableData = result.rows[0].table_data;
          if (typeof tableData === "string") {
            try {
              tableData = JSON.parse(tableData);
            } catch (e) {
              console.error(`Failed to parse table_data string for item ${boqItemId}`, e);
              continue;
            }
          }

          let editsAppliedToThisItem = 0;

          // Apply Engine Edits (materialLines)
          for (const [itemIdxStr, fields] of Object.entries(types.engine)) {
            const itemIdx = parseInt(itemIdxStr, 10);
            if (tableData.materialLines && tableData.materialLines[itemIdx]) {
              console.log(`Applying ENGINE edits to material index ${itemIdx} of BOQ Item ${boqItemId}`);
              const f = fields as any;
              // MaterialLines uses supplyRate/installRate (camelCase)
              if (f.supply_rate !== undefined) tableData.materialLines[itemIdx].supplyRate = Number(f.supply_rate);
              else if (f.rate !== undefined) tableData.materialLines[itemIdx].supplyRate = Number(f.rate);
              if (f.install_rate !== undefined) tableData.materialLines[itemIdx].installRate = Number(f.install_rate);
              if (f.qty !== undefined) tableData.materialLines[itemIdx].perUnitQty = Number(f.qty);
              if (isBoqVersion) {
                const editedKeys: string[] = [];
                if (f.supply_rate !== undefined || f.rate !== undefined) editedKeys.push("supplyRate");
                if (f.install_rate !== undefined) editedKeys.push("installRate");
                if (f.qty !== undefined) editedKeys.push("perUnitQty");
                markBoqEdited(tableData.materialLines[itemIdx], editedKeys);
              }
              // Rate-amendment tracking fields were being dropped here — carry them through
              // just like the manual/step11_items branch below already does via spread.
              if (f.rate_amendment_status !== undefined) {
                // Guard: never let a stale client-side edit downgrade an already-resolved
                // amendment (approved/rejected) back to pending/draft. Without this, a
                // leftover 'pending' value cached in the browser's local edit state — from
                // before the admin's approval — could get resent on a later, unrelated
                // autosave and silently flip the item back to 'pending' after it had
                // already been approved, making it look like the approval never happened.
                const currentAmendStatus = tableData.materialLines[itemIdx].rate_amendment_status;
                const isAlreadyResolved = currentAmendStatus === 'approved' || currentAmendStatus === 'rejected';
                const clientWantsUnresolved = f.rate_amendment_status === 'pending' || f.rate_amendment_status === 'draft';
                if (!(isAlreadyResolved && clientWantsUnresolved)) {
                  tableData.materialLines[itemIdx].rate_amendment_status = f.rate_amendment_status;
                }
              }
              if (f.original_rate !== undefined) tableData.materialLines[itemIdx].original_rate = f.original_rate;
              // Lets the user choose, per amended rate, whether the PO should use the
              // original rate (default, unchanged behavior) or the amended rate.
              if (f.po_use_amended_rate !== undefined) tableData.materialLines[itemIdx].po_use_amended_rate = f.po_use_amended_rate;
              // "indicate" (the red-flag checkbox on a row) was missing from this allow-list.
              // The manual/step11_items branch below saves it fine (it spreads all fields),
              // but engine-based material lines only copy specific whitelisted fields, so
              // checking "Indicate" on an engine item was silently never persisted — the
              // very next autosave refresh would then snap the checkbox back to unchecked.
              if (f.indicate !== undefined) tableData.materialLines[itemIdx].indicate = f.indicate;
              editsAppliedToThisItem++;
            }
          }

          // Apply Manual Edits (step11_items)
          for (const [itemIdxStr, fields] of Object.entries(types.manual)) {
            const itemIdx = parseInt(itemIdxStr, 10);
            if (tableData.step11_items && tableData.step11_items[itemIdx]) {
              console.log(`Applying MANUAL edits to sub-item index ${itemIdx} of BOQ Item ${boqItemId}`);
              {
                const incoming: any = { ...(fields as any) };
                const curStatus = tableData.step11_items[itemIdx].rate_amendment_status;
                const alreadyResolved = curStatus === 'approved' || curStatus === 'rejected';
                const staleUnresolved = incoming.rate_amendment_status === 'pending' || incoming.rate_amendment_status === 'draft';
                if (alreadyResolved && staleUnresolved) {
                  // A stale client-side draft/pending flag must never overwrite an admin decision.
                  incoming.rate_amendment_status = curStatus;
                  delete incoming.original_rate;
                }
                tableData.step11_items[itemIdx] = {
                  ...tableData.step11_items[itemIdx],
                  ...incoming
                };
              }
              if (isBoqVersion) {
                const AMOUNT_KEYS = ["qty", "qtyPerSqf", "supply_rate", "install_rate", "rate", "unit", "amount"];
                markBoqEdited(tableData.step11_items[itemIdx], Object.keys(fields as any).filter(k => AMOUNT_KEYS.indexOf(k) !== -1));
              }
              editsAppliedToThisItem++;
            }
          }

          if (editsAppliedToThisItem > 0) {
            // Update DB with modified table_data object (stringified)
            const updateResult = await query(
              `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
              [JSON.stringify(tableData), computeItemValue(tableData), boqItemId]
            );
            console.log(`[save-edits] DB UPDATE SUCCESS for ${boqItemId}. Rows affected: ${updateResult.rowCount}`);

            // Fetch the updated row so we can return authoritative data to the client
            try {
              const fresh = await query(
                `SELECT id, project_id, version_id, estimator, table_data, created_at FROM boq_items WHERE id = $1`,
                [boqItemId],
              );
              if (fresh.rows.length > 0) {
                const row = fresh.rows[0];
                updatedRows.push({
                  id: row.id,
                  project_id: row.project_id,
                  version_id: row.version_id,
                  estimator: row.estimator,
                  table_data: typeof row.table_data === "string" ? JSON.parse(row.table_data) : row.table_data,
                  created_at: row.created_at,
                });
              }
            } catch (e) {
              console.warn(`[save-edits] Failed to re-select updated row ${boqItemId}:`, e);
            }

            totalItemsUpdated++;
          }
        }

        console.log(`Successfully finished saving edits. Total BOQ items updated: ${totalItemsUpdated}`);

        // Recalculate project value for the version's project
        const verRes = await query(`SELECT project_id FROM boq_versions WHERE id = $1`, [versionId]);
        if (verRes.rows.length > 0) {
          await recalculateProjectValue(verRes.rows[0].project_id, versionId);
        }

        // Log edit in history
        if (totalItemsUpdated > 0) {
          try {
            const user = (req as any).user;
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, created_at)
               VALUES ($1, $2, $3, 'edited', NOW())`,
              [versionId, user?.id, user?.fullName || user?.username]
            );
          } catch (hErr) {
            console.warn("Failed to log edit history:", hErr);
          }
        }

        res.json({ message: "Edits saved successfully", updatedItems: updatedRows });

        // Sync to Sketch if linked (non-blocking). Material qty edits in a BOM version are saved
        // through this route, which previously never told the sketch plan about them.
        for (const row of updatedRows) {
          bomSketchSync.syncBoqItemToSketch(row.id, row.table_data).catch(err => console.error("Sync to sketch failed:", err));
        }
      } catch (err) {
        console.error("POST /api/boq-versions/:versionId/save-edits error", err);
        res.status(500).json({ message: "Failed to save edits" });
      }
    },
  );

  // PATCH /api/boq-history/:historyId/reason - Admin can update reason for a history entry
  app.patch(
    "/api/boq-history/:historyId/reason",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const user = (req as any).user;
        if (!user || user.role !== 'admin') {
          return res.status(403).json({ message: "Forbidden: Only admins can update history reasons" });
        }
        const { historyId } = req.params;
        const { reason } = req.body;
        if (typeof reason !== 'string') {
          return res.status(400).json({ message: "reason must be a string" });
        }
        const result = await query(
          `UPDATE boq_history SET reason = $1 WHERE id = $2 RETURNING id, reason`,
          [reason.trim(), historyId]
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ message: "History entry not found" });
        }
        res.json({ success: true, history: result.rows[0] });
      } catch (err) {
        console.error("PATCH /api/boq-history/:historyId/reason error", err);
        res.status(500).json({ message: "Failed to update reason" });
      }
    }
  );

  // GET /api/boq-versions/:versionId/price-changes - NEW FEATURE: compares the
  // supply rate captured on each material line (at the time it was added to
  // this BOQ) against that material's CURRENT rate in the master `materials`
  // table. Powers the blinking "Price Update" button next to the search bar
  // on the Finalize BOQ page — this is the only thing that endpoint needs.
  app.get(
    "/api/boq-versions/:versionId/price-changes",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;

        const itemsRes = await query(
          `SELECT id, table_data FROM boq_items WHERE version_id = $1`,
          [versionId]
        );

        // Collect every material line across every item in this version that
        // (a) references a real master material by id, and (b) has a
        // captured rate to compare against. Manual/typed-in materials (no
        // material id) are skipped — there's nothing in the master catalog
        // to compare them to.
        type LineRef = { itemId: string; itemName: string; materialId: string; materialName: string; oldRate: number };
        const lineRefs: LineRef[] = [];
        const materialIds = new Set<string>();

        for (const row of itemsRes.rows) {
          let td = row.table_data;
          if (typeof td === "string") {
            try { td = JSON.parse(td); } catch { td = {}; }
          }
          td = td || {};
          const itemName = td.product_name || td.item || td.name || td.category_name || "Unknown Item";
          const materialLines: any[] = Array.isArray(td.materialLines) ? td.materialLines : [];
          materialLines.forEach((ml) => {
            const materialId = ml?.id || ml?.materialId;
            const oldRate = Number(ml?.supplyRate ?? ml?.rate);
            if (!materialId || Number.isNaN(oldRate)) return;
            materialIds.add(materialId);
            lineRefs.push({ itemId: row.id, itemName, materialId, materialName: ml.name || "Unknown Material", oldRate });
          });
        }

        if (materialIds.size === 0) {
          res.json({ changes: [] });
          return;
        }

        const materialsRes = await query(
          `SELECT id, name, rate FROM materials WHERE id = ANY($1::uuid[])`,
          [Array.from(materialIds)]
        );
        const currentRateById = new Map<string, { name: string; rate: number }>();
        materialsRes.rows.forEach((m: any) => {
          currentRateById.set(m.id, { name: m.name, rate: Number(m.rate) });
        });

        // Changes the user already chose "Ignore" for shouldn't keep coming
        // back every time this endpoint is re-polled. Pull the most recent
        // Ignored decision per (item, material) on this BOQ version and
        // skip re-surfacing it — UNLESS the catalog rate has moved again
        // since it was ignored, in which case it's a genuinely new change.
        const ignoredRes = await query(
          `SELECT DISTINCT ON (boq_id, material_id) boq_id, material_id, new_rate
             FROM boq_price_update_audit
            WHERE boq_version_id = $1 AND action = 'Ignored'
            ORDER BY boq_id, material_id, created_at DESC`,
          [versionId]
        );
        const lastIgnoredRateByKey = new Map<string, number>();
        ignoredRes.rows.forEach((row: any) => {
          lastIgnoredRateByKey.set(`${row.boq_id}|${row.material_id}`, Number(row.new_rate));
        });

        const changes = lineRefs
          .map((ref) => {
            const current = currentRateById.get(ref.materialId);
            if (!current || Number.isNaN(current.rate)) return null;
            if (current.rate === ref.oldRate) return null;
            const lastIgnoredRate = lastIgnoredRateByKey.get(`${ref.itemId}|${ref.materialId}`);
            if (lastIgnoredRate !== undefined && lastIgnoredRate === current.rate) return null;
            return {
              itemId: ref.itemId,
              itemName: ref.itemName,
              materialId: ref.materialId,
              materialName: current.name || ref.materialName,
              oldRate: ref.oldRate,
              newRate: current.rate,
            };
          })
          .filter(Boolean);

        res.json({ changes });
      } catch (err) {
        console.error("GET /api/boq-versions/:versionId/price-changes error", err);
        res.status(500).json({ message: "Failed to check for price changes" });
      }
    }
  );

  // Applies a material's new catalog rate to a single material line inside a
  // boq_items.table_data blob (materialLines and/or step11_items), mirroring
  // the field-touching convention already used by the bom-rate-changes
  // approve/reject routes above. Returns true if any line was actually changed.
  function applyMaterialRateToTableData(tableData: any, materialId: string, newRate: number): boolean {
    if (!tableData) return false;
    let changed = false;
    const matches = (line: any) => line && (String(line.id) === String(materialId) || String(line.materialId) === String(materialId));
    const applyLine = (line: any) => {
      const installRate = Number(line.installRate ?? line.install_rate ?? 0) || 0;
      if (line.supplyRate !== undefined) line.supplyRate = newRate;
      if (line.supply_rate !== undefined) line.supply_rate = newRate;
      if (line.rateSqft !== undefined) line.rateSqft = newRate;
      line.rate = newRate + installRate;
      const qtyVal = line.requiredQty ?? line.qty ?? line.perUnitQty ?? line.baseQty;
      if (qtyVal !== undefined) {
        line.amount = (line.rate || 0) * (Number(qtyVal) || 0);
      }
      changed = true;
      return line;
    };
    if (Array.isArray(tableData.materialLines)) {
      tableData.materialLines = tableData.materialLines.map((line: any) => (matches(line) ? applyLine(line) : line));
    }
    if (Array.isArray(tableData.step11_items)) {
      tableData.step11_items = tableData.step11_items.map((line: any) => (matches(line) ? applyLine(line) : line));
    }
    return changed;
  }

  // POST /api/boq-versions/:versionId/price-changes/resolve - Centralized
  // "Finalize BOQ -> Price Updates -> Update/Ignore" action. For each
  // { itemId, materialId } change:
  //   - "update": syncs the material's current catalog rate into Manage
  //     Product (step11_products/step11_product_items), the BOQ item, and
  //     the linked BOM item (via copied_from_item_id) — and nothing else.
  //     Manage Materials is never written to; the materials table is only
  //     ever read here as the source of the new rate.
  //   - "ignore": records the decision, changes nothing.
  // A full audit row is written for every change, either way.
  app.post(
    "/api/boq-versions/:versionId/price-changes/resolve",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const action: "update" | "ignore" = req.body?.action === "ignore" ? "ignore" : "update";
        const changes: Array<{ itemId: string; materialId: string }> = Array.isArray(req.body?.changes) ? req.body.changes : [];

        if (changes.length === 0) {
          res.status(400).json({ message: "changes[] is required" });
          return;
        }

        const userId = req.user?.id || null;
        const userName = (req.user as any)?.fullName || req.user?.username || null;

        const boqVerRes = await query(
          `SELECT id, project_id, project_name, version_number, source_version_id, type FROM boq_versions WHERE id = $1`,
          [versionId]
        );
        const boqVersion = boqVerRes.rows[0];

        const results: any[] = [];

        for (const change of changes) {
          const { itemId, materialId } = change || {};
          if (!itemId || !materialId) continue;

          try {
            const itemRes = await query(
              `SELECT id, project_id, version_id, table_data, copied_from_item_id FROM boq_items WHERE id = $1 AND version_id = $2`,
              [itemId, versionId]
            );
            if (itemRes.rows.length === 0) {
              results.push({ itemId, materialId, error: "BOQ item not found" });
              continue;
            }
            const boqItem = itemRes.rows[0];
            let tableData = boqItem.table_data;
            if (typeof tableData === "string") { try { tableData = JSON.parse(tableData); } catch { tableData = {}; } }
            tableData = tableData || {};

            // Find the material line for its current (pre-update) values.
            const allLines = [
              ...(Array.isArray(tableData.materialLines) ? tableData.materialLines : []),
              ...(Array.isArray(tableData.step11_items) ? tableData.step11_items : []),
            ];
            const line = allLines.find((l: any) => l && (String(l.id) === String(materialId) || String(l.materialId) === String(materialId)));
            const oldRate = Number(line?.supplyRate ?? line?.supply_rate ?? line?.rate ?? 0);
            const productId = tableData.product_id || null;
            const itemName = tableData.product_name || tableData.item || tableData.name || tableData.category_name || "Unknown Item";

            const matRes = await query(`SELECT id, name, rate, shop_id FROM materials WHERE id = $1`, [materialId]);
            const material = matRes.rows[0];
            const newRate = material ? Number(material.rate) : oldRate;
            const materialName = material?.name || line?.name || "Unknown Material";

            let shopName: string | null = null;
            if (material?.shop_id) {
              const shopRes = await query(`SELECT name FROM shops WHERE id = $1`, [material.shop_id]);
              shopName = shopRes.rows[0]?.name || null;
            }

            let productName: string | null = null;
            if (productId) {
              const prodRes = await query(`SELECT name FROM products WHERE id = $1`, [productId]);
              productName = prodRes.rows[0]?.name || tableData.product_name || null;
            }

            let manageProductStatus = "Not Updated";
            let boqStatus = "Not Updated";
            let bomStatus = "Not Updated";
            let bomItemId: string | null = null;
            let bomVersionId: string | null = null;
            let bomVersionNumber: number | null = null;

            if (action === "update") {
              // 1. BOQ. Strip the frontend's cached total before recomputing —
              // computeItemValue() short-circuits to that stale cache when
              // present, which would silently re-save the OLD total even
              // though the rate inside the line just changed.
              delete tableData.frontend_computed_value;
              if (applyMaterialRateToTableData(tableData, materialId, newRate)) {
                await query(
                  `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
                  [JSON.stringify(tableData), computeItemValue(tableData), boqItem.id]
                );
                boqStatus = "Updated";
              }

              // 2. BOM. Primary link is copied_from_item_id, but that's only
              // set on items that arrived via the explicit "sync from BOM"
              // action — plenty of legitimate BOQ items (added directly on
              // the BOQ page, or from older data) never get that column set.
              // So on top of the direct link, ALSO scan every item in the
              // linked BOM version for the same material and patch every
              // match. This is idempotent (only lines that actually contain
              // the material get touched) and covers a material appearing on
              // more than one BOM line.
              //
              // Isolation guard: the write-through is only valid from a BOQ into
              // the BOM it was created from (its own source_version_id). Without
              // this, a cloned version (BOM v2 from v1, or BOQ v2 from BOQ v1)
              // follows copied_from_item_id straight into the OTHER version's
              // items and rewrites them — including an approved/locked v1.
              const bomItemIdsToUpdate = new Set<string>();
              let ownSourceBomId: string | null = null;
              if (boqVersion?.type === "boq" && boqVersion?.source_version_id) {
                const srcVer = await getVersionState(boqVersion.source_version_id);
                if (srcVer?.type === "bom") ownSourceBomId = srcVer.id;
              }
              let bomVersionIdForScan: string | null = ownSourceBomId;

              if (ownSourceBomId && boqItem.copied_from_item_id) {
                const linkedRes = await query(`SELECT version_id FROM boq_items WHERE id = $1`, [boqItem.copied_from_item_id]);
                if (linkedRes.rows[0]?.version_id === ownSourceBomId) {
                  bomItemIdsToUpdate.add(boqItem.copied_from_item_id);
                }
              }

              if (bomVersionIdForScan) {
                const bomCandidatesRes = await query(
                  `SELECT id, table_data FROM boq_items WHERE version_id = $1`,
                  [bomVersionIdForScan]
                );
                for (const cand of bomCandidatesRes.rows) {
                  let candTd = cand.table_data;
                  if (typeof candTd === "string") { try { candTd = JSON.parse(candTd); } catch { candTd = {}; } }
                  candTd = candTd || {};
                  const candLines = [
                    ...(Array.isArray(candTd.materialLines) ? candTd.materialLines : []),
                    ...(Array.isArray(candTd.step11_items) ? candTd.step11_items : []),
                  ];
                  const hasMaterial = candLines.some((l: any) => l && (String(l.id) === String(materialId) || String(l.materialId) === String(materialId)));
                  if (hasMaterial) bomItemIdsToUpdate.add(cand.id);
                }
              }

              for (const bomId of bomItemIdsToUpdate) {
                const bomItemRes = await query(
                  `SELECT id, table_data, version_id FROM boq_items WHERE id = $1`,
                  [bomId]
                );
                if (bomItemRes.rows.length === 0) continue;
                const bomItem = bomItemRes.rows[0];
                let bomTableData = bomItem.table_data;
                if (typeof bomTableData === "string") { try { bomTableData = JSON.parse(bomTableData); } catch { bomTableData = {}; } }
                bomTableData = bomTableData || {};
                delete bomTableData.frontend_computed_value;
                if (applyMaterialRateToTableData(bomTableData, materialId, newRate)) {
                  await query(
                    `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
                    [JSON.stringify(bomTableData), computeItemValue(bomTableData), bomItem.id]
                  );
                  bomStatus = "Updated";
                  bomItemId = bomItemId || bomItem.id;
                  bomVersionId = bomVersionId || bomItem.version_id;
                }
              }
              if (bomVersionId) {
                const bomVerRes = await query(`SELECT version_number FROM boq_versions WHERE id = $1`, [bomVersionId]);
                bomVersionNumber = bomVerRes.rows[0]?.version_number ?? null;
              }

              // 3. Manage Product (step11_products / step11_product_items) —
              // the SAME config(s) Manage Product's own Price Update reads/
              // writes. A product can have MORE THAN ONE saved configuration
              // (e.g. per-location variants under different config_name
              // values), so every config for this product_id that actually
              // contains the material must be updated — not just the single
              // most-recently-created one. Never touches Manage Materials.
              if (productId) {
                const allConfigsRes = await query(
                  `SELECT id FROM step11_products WHERE product_id = $1`,
                  [productId]
                );
                let anyConfigUpdated = false;
                for (const cfg of allConfigsRes.rows) {
                  const step11ProductId = cfg.id;
                  // Match by material_id whenever the row actually has one —
                  // only fall back to matching by name for legacy/manual rows
                  // with no id link. Matching by name as an OR (regardless of
                  // whether id is present) is what let two different
                  // materials that just happen to share a display name
                  // (e.g. two test materials both called "testing 2", one in
                  // kg, one in pcs) clobber each other's rate.
                  const updRes = await query(
                    `UPDATE step11_product_items SET
                       supply_rate = $1, rate = $1 + COALESCE(install_rate, 0),
                       amount = COALESCE(qty, 0) * ($1 + COALESCE(install_rate, 0))
                     WHERE step11_product_id = $2
                       AND (
                         (material_id IS NOT NULL AND material_id::text = $3::text)
                         OR (material_id IS NULL AND material_name = $4)
                       )`,
                    [newRate, step11ProductId, materialId, materialName]
                  );
                  if ((updRes.rowCount || 0) > 0) {
                    await query(
                      `UPDATE step11_products SET total_cost = (
                         SELECT COALESCE(SUM(qty * (COALESCE(supply_rate, 0) + COALESCE(install_rate, 0))), 0)
                         FROM step11_product_items WHERE step11_product_id = $1
                       ), updated_at = NOW() WHERE id = $1`,
                      [step11ProductId]
                    );
                    anyConfigUpdated = true;
                  }
                }
                if (anyConfigUpdated) manageProductStatus = "Updated";
              }

              // Recalculate affected totals on both versions.
              await recalculateProjectValue(boqItem.project_id, versionId);
              if (bomVersionId) await recalculateProjectValue(boqItem.project_id, bomVersionId);
            }

            await query(
              `INSERT INTO boq_price_update_audit (
                 project_id, project_name, material_id, material_name, product_id, product_name,
                 shop_id, shop_name, previous_rate, new_rate, action,
                 manage_product_status, boq_status, bom_status,
                 boq_id, boq_version_id, boq_version_number,
                 bom_id, bom_version_id, bom_version_number,
                 user_id, user_name
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
              [
                boqItem.project_id, boqVersion?.project_name || null,
                materialId, materialName, productId, productName,
                material?.shop_id || null, shopName,
                oldRate, newRate, action === "update" ? "Updated" : "Ignored",
                action === "update" ? manageProductStatus : "Not Updated",
                action === "update" ? boqStatus : "Not Updated",
                action === "update" ? bomStatus : "Not Updated",
                boqItem.id, versionId, boqVersion?.version_number ?? null,
                bomItemId, bomVersionId, bomVersionNumber,
                userId, userName,
              ]
            );

            results.push({
              itemId, materialId, itemName, materialName, oldRate, newRate, action,
              manageProductStatus: action === "update" ? manageProductStatus : "Not Updated",
              boqStatus: action === "update" ? boqStatus : "Not Updated",
              bomStatus: action === "update" ? bomStatus : "Not Updated",
            });
          } catch (innerErr) {
            console.error("price-changes/resolve item error", itemId, materialId, innerErr);
            results.push({ itemId, materialId, error: "Failed to process this change" });
          }
        }

        res.json({ success: true, action, results });
      } catch (err) {
        console.error("POST /api/boq-versions/:versionId/price-changes/resolve error", err);
        res.status(500).json({ message: "Failed to resolve price change(s)" });
      }
    }
  );

  // GET /api/boq-versions/:versionId/price-changes/audit - Mandatory audit
  // trail for every Update/Ignore decision made on this BOQ version.
  app.get(
    "/api/boq-versions/:versionId/price-changes/audit",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const auditRes = await query(
          `SELECT * FROM boq_price_update_audit WHERE boq_version_id = $1 ORDER BY created_at DESC`,
          [versionId]
        );
        res.json({ audit: auditRes.rows });
      } catch (err) {
        console.error("GET /api/boq-versions/:versionId/price-changes/audit error", err);
        res.status(500).json({ message: "Failed to fetch price update audit" });
      }
    }
  );

  // GET /api/boq-versions/:versionId/history - Fetch history for a version
  app.get(
    "/api/boq-versions/:versionId/history",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const result = await query(
          `SELECT h.*,
            CASE 
              WHEN (h.item_name IS NULL OR h.item_name = '' OR h.item_name = 'Unknown Item' OR h.item_name = 'Unnamed Item')
                AND h.item_id IS NOT NULL 
                AND bi.table_data IS NOT NULL
              THEN COALESCE(
                bi.table_data->>'product_name',
                bi.table_data->>'item',
                bi.table_data->>'name',
                bi.table_data->>'category_name',
                bi.estimator,
                h.item_name
              )
              ELSE COALESCE(h.item_name, 'Unknown Item')
            END AS resolved_item_name
          FROM boq_history h
          LEFT JOIN boq_items bi ON bi.id = h.item_id
          WHERE h.version_id = $1 
          ORDER BY h.created_at DESC`,
          [versionId]
        );
        // Map resolved_item_name back to item_name for the client
        const history = result.rows.map((row: any) => ({
          ...row,
          item_name: row.resolved_item_name || row.item_name || 'Unknown Item'
        }));
        res.json({ history });
      } catch (err) {
        console.error("GET /api/boq-versions/:versionId/history error", err);
        res.status(500).json({ message: "Failed to fetch history" });
      }
    }
  );

  // GET /api/boq-projects/:projectId/all-history - Fetch history for all versions of a project
  app.get(
    "/api/boq-projects/:projectId/all-history",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId } = req.params;
        const result = await query(
          `SELECT h.*, v.version_number, v.type as version_type,
            CASE 
              WHEN (h.item_name IS NULL OR h.item_name = '' OR h.item_name = 'Unknown Item' OR h.item_name = 'Unnamed Item')
                AND h.item_id IS NOT NULL 
                AND bi.table_data IS NOT NULL
              THEN COALESCE(
                bi.table_data->>'product_name',
                bi.table_data->>'item',
                bi.table_data->>'name',
                bi.table_data->>'category_name',
                bi.estimator,
                h.item_name
              )
              ELSE COALESCE(h.item_name, 'Unknown Item')
            END AS resolved_item_name
          FROM boq_history h
          JOIN boq_versions v ON v.id = h.version_id
          LEFT JOIN boq_items bi ON bi.id = h.item_id
          WHERE v.project_id = $1 
          ORDER BY v.version_number DESC, h.created_at DESC`,
          [projectId]
        );
        // Map resolved_item_name back to item_name for the client
        const history = result.rows.map((row: any) => ({
          ...row,
          item_name: row.resolved_item_name || row.item_name || 'Unknown Item'
        }));
        res.json({ history });
      } catch (err) {
        console.error("GET /api/boq-projects/:projectId/all-history error", err);
        res.status(500).json({ message: "Failed to fetch all history" });
      }
    }
  );

  app.put("/api/boq-versions/:id/sync-project-value", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { project_value, project_id, budget, revenue, profit, margin } = req.body;

      if (project_value !== undefined) {
        await query(`UPDATE boq_versions SET project_value = $1, updated_at = NOW() WHERE id = $2`, [project_value.toString(), id]);
      }

      // Also sync financial snapshot (budget, revenue, profit, margin) so the
      // Project Dashboard shows real numbers even before "Make Final" is clicked.
      if (budget !== undefined && revenue !== undefined) {
        const p = profit !== undefined ? profit : (revenue - budget);
        const m = margin !== undefined ? margin : (revenue !== 0 ? (p / revenue) * 100 : 0);
        await query(
          `UPDATE boq_versions SET final_budget = $1, final_revenue = $2, final_profit = $3, final_margin = $4, updated_at = NOW() WHERE id = $5`,
          [budget, revenue, p, m, id]
        );
      }

      if (project_id) {
        await recalculateProjectValue(project_id, id);
      }

      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to sync project value" });
    }
  });

  // PUT /api/boq-versions/:versionId - Update version status (lock/submit)
  app.put(
    "/api/boq-versions/:versionId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const { status, column_config, is_locked, type: newType, is_boq_submission, is_disabled, project_value } = req.body;

        if (project_value !== undefined) {
          await query(
            `UPDATE boq_versions SET project_value = $1, updated_at = NOW() WHERE id = $2`,
            [project_value.toString(), versionId]
          );
        }

        if (is_disabled !== undefined) {
          await query(
            `UPDATE boq_versions SET is_disabled = $1, updated_at = NOW() WHERE id = $2`,
            [is_disabled, versionId]
          );
        }

        if (status && !["draft", "submitted", "pending_approval", "approved", "rejected", "edit_requested"].includes(status)) {
          res.status(400).json({ message: "Invalid status" });
          return;
        }

        if (status === "pending_approval" || status === "submitted") {
          // Check if there are any pending rate change requests for this version
          const { rows: pendingRequests } = await query(
            `SELECT id FROM bom_rate_change_requests WHERE version_id = $1 AND status = 'pending'`,
            [versionId]
          );
          if (pendingRequests.length > 0) {
            res.status(400).json({ message: "Cannot submit BOM while there are pending rate change requests." });
            return;
          }
        }

        if (column_config !== undefined) {
          await query(
            `UPDATE boq_versions SET column_config = $1, updated_at = NOW() WHERE id = $2`,
            [column_config, versionId]
          );
        }

        if (is_boq_submission !== undefined) {
          await query(
            `UPDATE boq_versions SET is_boq_submission = $1, updated_at = NOW() WHERE id = $2`,
            [is_boq_submission, versionId]
          );
        }

        // Allow changing type (e.g. Finance team upgrading a BOM → BOQ when submitting for BOQ approval)
        if (newType && ["bom", "boq"].includes(newType)) {
          await query(
            `UPDATE boq_versions SET type = $1, updated_at = NOW() WHERE id = $2`,
            [newType, versionId]
          );
        }

        if (is_locked !== undefined) {
          await query(
            `UPDATE boq_versions SET is_locked = $1, updated_at = NOW() WHERE id = $2`,
            [is_locked, versionId]
          );

          if (is_locked) {
            try {
              const user = (req as any).user;
              // Also ensure status is 'submitted' if locked by non-admin
              if (user.role !== 'admin' && user.role !== 'software_team') {
                await query(`UPDATE boq_versions SET status = 'submitted' WHERE id = $1 AND status = 'draft'`, [versionId]);
              }
              await query(
                `INSERT INTO boq_history (version_id, user_id, user_full_name, action, created_at)
                 VALUES ($1, $2, $3, 'locked', NOW())`,
                [versionId, user?.id, user?.fullName || user?.username]
              );
            } catch (hErr) {
              console.warn("Failed to log lock history:", hErr);
            }
          }
        }

        if (status) {
          await query(
            `UPDATE boq_versions SET status = $1, is_cleared = FALSE, updated_at = NOW() WHERE id = $2`,
            [status, versionId]
          );

          try {
            const user = (req as any).user;
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, created_at)
               VALUES ($1, $2, $3, $4, NOW())`,
              [versionId, user?.id, user?.fullName || user?.username, status]
            );
          } catch (hErr) {
            console.warn("Failed to log status history:", hErr);
          }

          // --- Notify admins when a version is submitted for approval (fire-and-forget) ---
          if (status === "pending_approval" || status === "submitted") {
            (async () => {
              try {
                const user = (req as any).user;
                const vRes = await query(
                  `SELECT bv.version_number, bv.type, bp.name as project_name
                   FROM boq_versions bv LEFT JOIN boq_projects bp ON bv.project_id = bp.id
                   WHERE bv.id = $1`,
                  [versionId]
                );
                const v = vRes.rows[0];
                if (!v) return;

                const adminRes = await query(
                  `SELECT username FROM users WHERE role = 'admin' AND approved = 'approved'`
                );
                const adminEmails: string[] = adminRes.rows
                  .map((r: any) => r.username)
                  .filter((email: string) => email && email.includes("@"))
                  // Don't notify the person who just submitted it themselves
                  // (relevant when an admin submits their own BOM/BOQ).
                  .filter((email: string) => email.toLowerCase() !== (user?.username || "").toLowerCase());

                const envAdminEmail = process.env.ADMIN_EMAIL;
                if (envAdminEmail && !adminEmails.includes(envAdminEmail)) {
                  adminEmails.push(envAdminEmail);
                }

                if (adminEmails.length > 0) {
                  await sendVersionSubmittedEmail(adminEmails, {
                    submitterName: user?.fullName || user?.username || "Unknown User",
                    projectName: v.project_name || "Unknown Project",
                    versionNumber: v.version_number,
                    versionType: v.type === "boq" ? "boq" : "bom",
                  });
                } else {
                  console.warn("[EMAIL] No valid admin emails found for version submitted notification. Set ADMIN_EMAIL in .env or ensure admin usernames are email addresses.");
                }
              } catch (emailErr) {
                console.error("[EMAIL] Failed to send version submitted notification:", emailErr);
              }
            })();
          }
        }

        res.json({ message: "Version updated successfully" });
      } catch (err) {
        console.error("PUT /api/boq-versions/:versionId error", err);
        res.status(500).json({ message: "Failed to update version" });
      }
    }
  );

  // POST /api/boq-versions/:id/request-edit
  app.post(
    "/api/boq-versions/:id/request-edit",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body;
        const result = await query(
          "UPDATE boq_versions SET status = 'edit_requested', is_locked = TRUE, updated_at = NOW() WHERE id = $1 AND status = 'approved' RETURNING id",
          [id]
        );

        if (result.rowCount === 0) {
          return res.status(400).json({ message: "Can only request edit for approved versions" });
        }

        const user = (req as any).user;
        await query(
          `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason, created_at)
           VALUES ($1, $2, $3, 'edit_requested', $4, NOW())`,
          [id, user?.id, user?.fullName || user?.username, reason]
        );

        res.json({ message: "Edit request submitted successfully" });
      } catch (err) {
        console.error("POST /api/boq-versions/:id/request-edit error:", err);
        res.status(500).json({ message: "Failed to submit edit request" });
      }
    }
  );

  // POST /api/boq-versions/:id/category-order - Persist custom category sequence
  app.post(
    "/api/boq-versions/:id/category-order",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { categoryOrder } = req.body;

        if (!Array.isArray(categoryOrder)) {
          return res.status(400).json({ message: "categoryOrder array is required" });
        }

        await query(
          "UPDATE boq_versions SET category_order = $1, updated_at = NOW() WHERE id = $2",
          [JSON.stringify(categoryOrder), id]
        );

        res.json({ message: "Category order saved successfully" });
      } catch (err) {
        console.error("POST /api/boq-versions/:id/category-order error:", err);
        res.status(500).json({ message: "Failed to save category order" });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Frozen-version rule (single source of truth for the server).
  // A version is FROZEN when it has been locked, submitted, sent for approval,
  // approved, or is waiting on an edit request. A frozen version must never be
  // modified as a side effect of ANY other version's activity (sync, clone
  // write-through) and must not accept item add/edit/delete requests. The only
  // way to change it is the existing workflow: request-edit -> approve-edit -> draft.
  // Mirrors the read-only rules the UI already applies.
  // ---------------------------------------------------------------------------
  function isVersionFrozen(v: { status?: string | null; is_locked?: boolean | null } | null | undefined): boolean {
    if (!v) return false;
    if (v.is_locked === true) return true;
    return ["submitted", "pending_approval", "approved", "edit_requested"].includes(String(v.status || ""));
  }

  async function getVersionState(versionId: string | null | undefined) {
    if (!versionId) return null;
    const r = await query(
      `SELECT id, project_id, type, status, is_locked, source_version_id FROM boq_versions WHERE id = $1`,
      [versionId],
    );
    return r.rows[0] || null;
  }

  // ── BOM -> BOQ line-level sync helpers ─────────────────────────────────────
  // Used by BOTH sync paths (/sync-from-bom and syncBomVersionChangesToLinkedBoqs).
  //
  // Values edited directly in the BOQ are protected (see markBoqEdited /
  // keepBoqEditedFields): the BOM never overwrites them.
  // Scope is deliberately narrow: only the BOM-owned data that determines the
  // calculated AMOUNT is copied. BOQ-only data (finalize_* columns, override
  // rates, margins, is_lump_sum, frontend_computed_value, ...) is never in this
  // list, so a sync can never overwrite it. Nothing here inserts a row — callers
  // update the already-linked BOQ item in place, so it cannot create duplicates.

  // Stable (key-sorted) stringify so key-order differences never look like a change.
  function stableStringify(v: any): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
    return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + stableStringify(v[k])).join(",") + "}";
  }

  // Mirrors how Generate BOM totals a line: while a rate amendment is NOT approved,
  // the BOM total uses the line's original_rate. Copy that effective rate so the
  // BOQ total equals the BOM total. Amendment metadata itself is left untouched.
  function effectiveBomMaterialLines(lines: any[]): any[] {
    return lines.map((l: any) => {
      if (!l || typeof l !== "object") return l;
      const orig = l.original_rate;
      const hasOrig = orig !== undefined && orig !== null && orig !== "" && Number.isFinite(Number(orig));
      if (hasOrig && l.rate_amendment_status !== "approved") {
        return { ...l, supplyRate: Number(orig), installRate: 0 };
      }
      return l;
    });
  }

  // Records, on a BOQ line, which fields were edited directly in the BOQ (Finalize).
  // Set only by /save-edits when the edited version is a BOQ — never by a sync.
  function markBoqEdited(line: any, fields: string[]) {
    if (!line || typeof line !== "object" || fields.length === 0) return;
    const marks: Record<string, boolean> = (line.boq_edited && typeof line.boq_edited === "object") ? { ...line.boq_edited } : {};
    fields.forEach(f => { marks[f] = true; });
    line.boq_edited = marks;
  }

  // Line identity used to pair a BOM line with its BOQ counterpart: id / materialId /
  // itemKey, with an occurrence counter so the SAME material listed twice is paired
  // 1st-with-1st, 2nd-with-2nd (never cross-matched).
  function lineKeys(lines: any[]): string[] {
    const seen: Record<string, number> = {};
    return lines.map((l: any, i: number) => {
      const raw = l && typeof l === "object" ? (l.id ?? l.materialId ?? l.itemKey) : undefined;
      const base = raw !== undefined && raw !== null ? String(raw) : `#${i}`;
      seen[base] = (seen[base] || 0) + 1;
      return `${base}|${seen[base]}`;
    });
  }

  // Takes the BOM lines, but for every field the BOQ line was edited on directly
  // (boq_edited marks) keeps the BOQ's own value instead. All other fields, and any
  // line without marks, follow the BOM. A line the BOM removed stays removed.
  function keepBoqEditedFields(srcLines: any, boqLines: any): any {
    if (!Array.isArray(srcLines) || !Array.isArray(boqLines)) return srcLines;
    const boqKeys = lineKeys(boqLines);
    const boqByKey: Record<string, any> = {};
    boqLines.forEach((l: any, i: number) => { boqByKey[boqKeys[i]] = l; });
    const srcKeys = lineKeys(srcLines);
    return srcLines.map((sl: any, i: number) => {
      const bl = boqByKey[srcKeys[i]];
      const marks = bl && typeof bl === "object" && bl.boq_edited && typeof bl.boq_edited === "object" ? bl.boq_edited : null;
      if (!marks || !sl || typeof sl !== "object") return sl;
      const merged: any = { ...sl };
      Object.keys(marks).forEach(f => { if (marks[f] && bl[f] !== undefined) merged[f] = bl[f]; });
      merged.boq_edited = marks;
      return merged;
    });
  }

  // Copies the BOM-owned amount data from sourceTd onto newTd (mutates newTd only).
  // Never deletes anything on the target: a key missing on the source is skipped.
  // Returns the list of keys that actually changed ([] = already identical).
  function applyLineSyncFromBom(sourceTd: any, newTd: any): string[] {
    const LINE_SYNC_KEYS = ["materialLines", "step11_items", "configBasis", "use_standard_rate", "total_cost"];
    const changedKeys: string[] = [];
    if (!sourceTd || typeof sourceTd !== "object") return changedKeys;
    for (const key of LINE_SYNC_KEYS) {
      if (sourceTd[key] === undefined || sourceTd[key] === null) continue;
      // CHANGED: copy the BOM's lines exactly as the BOM shows them (amended rate included),
      // instead of reverting unapproved amended rates to original_rate. This keeps the BOQ
      // total equal to the BOM budget. effectiveBomMaterialLines() is kept above, unused here.
      let srcVal = sourceTd[key];
      // A value edited DIRECTLY in the BOQ wins: keep those fields from the BOQ line.
      if (key === "materialLines" || key === "step11_items") {
        srcVal = keepBoqEditedFields(srcVal, newTd[key]);
      }
      if (stableStringify(newTd[key]) === stableStringify(srcVal)) continue;
      newTd[key] = srcVal;
      changedKeys.push(key);
    }
    return changedKeys;
  }

  // Compact before/after view of only the lines that differ, for boq_history
  // (avoids storing the full line arrays as old/new values).
  function diffLinesForHistory(oldTd: any, newTd: any): { oldBrief: any[]; newBrief: any[] } {
    const brief = (l: any) => ({
      name: l?.name || l?.title || l?.id || "line",
      rate: (Number(l?.supplyRate ?? l?.supply_rate ?? 0) || 0) + (Number(l?.installRate ?? l?.install_rate ?? 0) || 0),
      qty: Number(l?.baseQty ?? l?.qty ?? 0) || 0,
    });
    const collect = (td: any) => {
      const m = new Map<string, any>();
      (Array.isArray(td?.materialLines) ? td.materialLines : []).forEach((l: any, i: number) => m.set(`m:${l?.id ?? l?.materialId ?? "#" + i}`, brief(l)));
      (Array.isArray(td?.step11_items) ? td.step11_items : []).forEach((l: any, i: number) => m.set(`s:${l?.id ?? l?.materialId ?? "#" + i}`, brief(l)));
      return m;
    };
    const oldM = collect(oldTd);
    const newM = collect(newTd);
    const oldBrief: any[] = [];
    const newBrief: any[] = [];
    newM.forEach((nv, k) => {
      const ov = oldM.get(k);
      if (!ov) { newBrief.push({ ...nv, note: "added" }); return; }
      if (ov.rate !== nv.rate || ov.qty !== nv.qty) { oldBrief.push(ov); newBrief.push(nv); }
    });
    oldM.forEach((ov, k) => {
      if (!newM.has(k)) oldBrief.push({ ...ov, note: "removed" });
    });
    return { oldBrief: oldBrief.slice(0, 25), newBrief: newBrief.slice(0, 25) };
  }

  // Push qty/name/unit/category/remarks changes made on a BOM version's items into
  // every already-created BOQ item that was copied from them (matched via
  // copied_from_item_id), no matter which BOQ version they were copied into.
  // Unlike /sync-from-bom (which only appends items missing from the target),
  // this UPDATES items that already exist on the BOQ side, so an edit made to an
  // approved BOM (change qty/rate -> approve again) is reflected on the Finalize BOQ
  // without anyone having to manually re-type the value there.
  // Also carries the BOM's line-level amount data (rates, lines, recipe basis) via
  // applyLineSyncFromBom(). Does NOT touch override/margin/finalize_* or any other
  // BOQ-only field, never touches frozen (submitted/approved/locked) BOQs, and only
  // syncs into BOQs whose own source BOM is this one.
  async function syncBomVersionChangesToLinkedBoqs(bomVersionId: string, userId?: string, userFullName?: string) {
    try {
      // NOTE: archiveService.archiveItem() is a SOFT archive — it inserts a row into
      // archive_records but does NOT remove/mutate the original boq_items row. So a
      // "deleted" BOM item still physically exists in this table with the same id.
      // We must exclude archived/trashed ids ourselves, otherwise a deleted BOM item
      // still shows up as a valid source and looks completely unchanged to the diff
      // below (its table_data never changed), so nothing happens on the BOQ side.
      const sourceArchivedIds = await archiveService.getArchivedItemIds('boq_items');
      const sourceTrashedIds = await archiveService.getTrashedItemIds('boq_items');
      const removedSourceIds = new Set([...sourceArchivedIds, ...sourceTrashedIds]);

      const bomItemsRes = await query(
        `SELECT id, table_data FROM boq_items WHERE version_id = $1 AND user_added IS NOT FALSE`,
        [bomVersionId]
      );
      if (bomItemsRes.rows.length === 0) return;

      // Keep the FULL id list (including deleted/archived ones) for finding linked
      // BOQ-side items below — we still need to find items copied from an id that
      // no longer counts as "live", precisely so we can flag them as orphaned.
      const allBomItemIds = bomItemsRes.rows.map((r: any) => r.id);

      const bomItemMap = new Map<string, any>();
      for (const row of bomItemsRes.rows) {
        if (removedSourceIds.has(row.id)) continue; // deleted from BOM — treat as gone
        let td = row.table_data;
        if (typeof td === 'string') { try { td = JSON.parse(td); } catch { td = {}; } }
        bomItemMap.set(row.id, td || {});
      }

      // Find every BOQ-side item that was ever copied from one of these BOM items,
      // in any target version (not just the version this BOM was originally copied into).
      // Joined to boq_versions so we refuse to touch (a) BOM-type versions — a v2
      // cloned from v1 also has copied_from_item_id pointing at v1's items but is
      // a separate working copy, not a "linked BOQ" — and (b) any frozen version.
      const targetItemsRes = await query(
        `SELECT i.id, i.version_id, i.table_data, i.copied_from_item_id,
                v.type AS version_type, v.status AS version_status, v.is_locked AS version_is_locked,
                v.source_version_id AS version_source_id, sv.type AS version_source_type
         FROM boq_items i
         JOIN boq_versions v ON v.id = i.version_id
         LEFT JOIN boq_versions sv ON sv.id = v.source_version_id
         WHERE i.copied_from_item_id = ANY($1::text[])`,
        [allBomItemIds]
      );
      if (targetItemsRes.rows.length === 0) return;

      const archivedIds = await archiveService.getArchivedItemIds('boq_items');
      const trashedIds = await archiveService.getTrashedItemIds('boq_items');

      const SYNCED_FIELDS = ['targetRequiredQty', 'requiredUnitType', 'product_name', 'category', 'remarks'];
      const affectedVersionIds = new Set<string>();
      let updatedCount = 0;
      let skippedNonBoq = 0;
      let skippedFrozen = 0;
      let skippedOtherSource = 0;

      for (const target of targetItemsRes.rows) {
        if (archivedIds.includes(target.id) || trashedIds.includes(target.id)) continue;

        // Isolation guard: never sync into another BOM version (e.g. v2 cloned
        // from v1) and never into a frozen version (e.g. the BOQ already sent
        // to the client). Checked BEFORE the orphan-archive and field-update
        // logic below so neither can run against a protected version.
        if (target.version_type !== "boq") { skippedNonBoq++; continue; }
        if (isVersionFrozen({ status: target.version_status, is_locked: target.version_is_locked })) { skippedFrozen++; continue; }
        // Single-source rule: a BOQ created from BOM Vx only ever receives changes
        // from BOM Vx. If this BOQ's own source is a different BOM, leave it alone.
        if (target.version_source_type === "bom" && target.version_source_id && target.version_source_id !== bomVersionId) { skippedOtherSource++; continue; }

        const sourceTd = bomItemMap.get(target.copied_from_item_id);
        if (!sourceTd) {
          // Source BOM item is gone (removed from the BOM and re-approved).
          // Archive the linked BOQ item so it disappears from Finalize BOQ too,
          // instead of silently leaving a stale item behind.
          try {
            const fullItemRes = await query(`SELECT * FROM boq_items WHERE id = $1`, [target.id]);
            if (fullItemRes.rows.length > 0) {
              const archived = await archiveService.archiveItem('boq_items', target.id, fullItemRes.rows[0]);
              if (archived) {
                affectedVersionIds.add(target.version_id);
                try {
                  let itemName = target.table_data;
                  if (typeof itemName === 'string') { try { itemName = JSON.parse(itemName); } catch { itemName = {}; } }
                  await query(
                    `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name, field_name, old_value, new_value, created_at)
                     VALUES ($1, $2, $3, 'AUTO_REMOVED_FROM_BOM', $4, $5, NULL, NULL, NULL, NOW())`,
                    [target.version_id, userId || 'system', userFullName || 'System', target.id, itemName?.product_name || itemName?.item || itemName?.name || "Unknown Item"]
                  );
                } catch (hErr) {
                  console.warn("[bom_boq_sync] Failed to log auto-removal history:", hErr);
                }
              }
            }
          } catch (delErr) {
            console.error("[bom_boq_sync] Failed to archive orphaned BOQ item", target.id, delErr);
          }
          continue;
        }

        let targetTd = target.table_data;
        if (typeof targetTd === 'string') { try { targetTd = JSON.parse(targetTd); } catch { targetTd = {}; } }

        const changedFields: { field: string; old_value: any; new_value: any }[] = [];
        const newTd = { ...targetTd };
        for (const field of SYNCED_FIELDS) {
          if (sourceTd[field] === undefined) continue;
          if (JSON.stringify(targetTd?.[field]) !== JSON.stringify(sourceTd[field])) {
            changedFields.push({ field, old_value: targetTd?.[field], new_value: sourceTd[field] });
            newTd[field] = sourceTd[field];
          }
        }

        // Line-level data (rates, lines, recipe basis) — updated in place on this
        // already-linked row, so it can never create a duplicate.
        const lineKeysChanged = applyLineSyncFromBom(sourceTd, newTd);
        if (lineKeysChanged.length > 0) {
          const d = diffLinesForHistory(targetTd, newTd);
          changedFields.push({ field: "lines", old_value: d.oldBrief, new_value: d.newBrief });
          // Drop the cached total so it is recomputed from the new lines instead of
          // silently re-saving the OLD amount (same handling as the price-update route).
          delete newTd.frontend_computed_value;
        }
        if (changedFields.length === 0) continue; // nothing actually changed, skip write + history noise

        newTd.bom_synced_at = new Date().toISOString();
        if (lineKeysChanged.length > 0) {
          await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(newTd), computeItemValue(newTd), target.id]);
        } else {
          await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(newTd), target.id]);
        }
        updatedCount++;
        affectedVersionIds.add(target.version_id);

        try {
          const itemName = newTd.product_name || newTd.item || newTd.name || "Unknown Item";
          for (const chg of changedFields) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name, field_name, old_value, new_value, created_at)
               VALUES ($1, $2, $3, 'AUTO_SYNCED_FROM_BOM', $4, $5, $6, $7, $8, NOW())`,
              [target.version_id, userId || 'system', userFullName || 'System', target.id, itemName, chg.field, JSON.stringify(chg.old_value), JSON.stringify(chg.new_value)]
            );
          }
        } catch (hErr) {
          console.warn("[bom_boq_sync] Failed to log auto-sync history:", hErr);
        }
      }

      // Recompute totals for every BOQ version that received an update
      for (const vId of Array.from(affectedVersionIds)) {
        try {
          const verRes = await query(`SELECT project_id FROM boq_versions WHERE id = $1`, [vId]);
          if (verRes.rows[0]?.project_id) {
            await recalculateProjectValue(verRes.rows[0].project_id, vId);
          }
        } catch (rErr) {
          console.warn("[bom_boq_sync] Failed to recalc project value for version", vId, rErr);
        }
      }

      console.log(`[bom_boq_sync] Auto-synced ${updatedCount} item(s) from BOM ${bomVersionId} into ${affectedVersionIds.size} linked BOQ version(s) (skipped: ${skippedFrozen} in frozen versions, ${skippedNonBoq} in non-BOQ versions, ${skippedOtherSource} linked to a different BOM)`);
    } catch (err) {
      console.error("[bom_boq_sync] syncBomVersionChangesToLinkedBoqs error:", err);
    }
  }

  // ==================== BOM APPROVAL ROUTES ====================

  // GET /api/bom-approvals - List all submitted BOM versions
  app.get(
    "/api/bom-approvals",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "product_manager", "pre_sales", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const user = (req as any).user;
        // Ensure columns exist

        let queryStr = "SELECT bv.*, bp.name as project_name, bp.client as project_client FROM boq_versions bv LEFT JOIN boq_projects bp ON bv.project_id = bp.id WHERE bv.status != 'draft' AND ((bv.is_cleared IS FALSE OR bv.is_cleared IS NULL) OR bv.status = 'edit_requested' OR bv.status = 'pending_approval' OR bv.status = 'submitted')";
        const params: any[] = [];

        // Admin/purchase/product/pre_sales/software_team should see all approvals; enforce project permissions only on other roles.
        const allowedToSeeAll = ["admin", "software_team", "purchase_team", "product_manager", "pre_sales"].includes(user.role);

        if (!allowedToSeeAll) {
          queryStr += ` AND bv.project_id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $1)`;
          params.push(user.id);
        }

        queryStr += " ORDER BY bv.created_at DESC";

        const result = await query(queryStr, params);
        res.json({ approvals: result.rows });
      } catch (err) {
        console.error("GET /api/bom-approvals error:", err);
        res.status(500).json({ message: "Failed to load BOM approval requests" });
      }
    }
  );

  // POST /api/bom-approvals/:id/approve - Approve a BOM version
  app.post(
    "/api/bom-approvals/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { is_locked } = req.body;

        if (is_locked !== undefined) {
          await query(
            "UPDATE boq_versions SET status = 'approved', is_locked = $1, updated_at = NOW() WHERE id = $2",
            [is_locked, id]
          );
        } else {
          // If no explicit lock state is passed (Standard Admin Dashboard Approval):
          // 1. If it's a standard Engineering submission (is_boq_submission is false/null), UNLOCK it for Finance.
          // 2. If it's a Finance BOQ submission (is_boq_submission is true), KEEP it locked.
          await query(
            "UPDATE boq_versions SET status = 'approved', is_locked = CASE WHEN is_boq_submission IS TRUE THEN TRUE ELSE FALSE END, updated_at = NOW() WHERE id = $1",
            [id]
          );
        }

        // Log approval in history
        try {
          const user = (req as any).user;
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, created_at)
             VALUES ($1, $2, $3, 'approved', NOW())`,
            [id, user?.id, user?.fullName || user?.username]
          );
        } catch (hErr) {
          console.warn("Failed to log approval history:", hErr);
        }

        // Push any qty/name/unit/category/remarks changes on this version's items into
        // every already-created Finalize BOQ item copied from them, so a re-approved
        // edit (edit request -> change qty -> approve) shows up there without a manual
        // re-sync. Safe to run even when this version's type is 'boq' — it only touches
        // rows whose copied_from_item_id matches one of this version's own items, which
        // will simply be zero for a boq-type version.
        try {
          const approver = (req as any).user;
          await syncBomVersionChangesToLinkedBoqs(id, approver?.id, approver?.fullName || approver?.username);
        } catch (syncErr) {
          console.error("[bom_boq_sync] Failed to auto-sync approved BOM changes to linked BOQ(s):", syncErr);
        }

        res.json({ message: "BOM version approved successfully" });

        // --- Notify submitter (and, for BOM, the finance team) on approval (fire-and-forget) ---
        (async () => {
          try {
            const approver = (req as any).user;
            const vRes = await query(
              `SELECT bv.version_number, bv.type, bp.name as project_name
               FROM boq_versions bv LEFT JOIN boq_projects bp ON bv.project_id = bp.id
               WHERE bv.id = $1`,
              [id]
            );
            const v = vRes.rows[0];
            if (!v) return;
            const isBoq = v.type === "boq";

            // Find whoever last submitted this version (most recent
            // 'submitted'/'pending_approval' entry in boq_history).
            const submitterRes = await query(
              `SELECT u.username FROM boq_history bh
               LEFT JOIN users u ON u.id = bh.user_id
               WHERE bh.version_id = $1 AND bh.action IN ('submitted', 'pending_approval')
               ORDER BY bh.created_at DESC LIMIT 1`,
              [id]
            );
            const submitterEmail: string | null = submitterRes.rows[0]?.username || null;

            const recipientEmails = new Set<string>();
            if (submitterEmail && submitterEmail.includes("@")) {
              recipientEmails.add(submitterEmail);
            }

            if (!isBoq) {
              // BOM approvals also notify the whole finance team.
              const financeRes = await query(
                `SELECT username FROM users WHERE role = 'finance_team' AND approved = 'approved'`
              );
              financeRes.rows.forEach((r: any) => {
                if (r.username && r.username.includes("@")) recipientEmails.add(r.username);
              });
            }

            // Don't notify the approver about their own action (relevant
            // when an admin approves a version they submitted themselves).
            const approverEmailLower = (approver?.username || "").toLowerCase();
            if (approverEmailLower) {
              Array.from(recipientEmails).forEach((e) => {
                if (e.toLowerCase() === approverEmailLower) recipientEmails.delete(e);
              });
            }

            if (recipientEmails.size > 0) {
              await sendVersionApprovedEmail(Array.from(recipientEmails), {
                projectName: v.project_name || "Unknown Project",
                versionNumber: v.version_number,
                versionType: isBoq ? "boq" : "bom",
                approvedBy: approver?.fullName || approver?.username,
              });
            }
          } catch (emailErr) {
            console.error("[EMAIL] Failed to send version approved notification:", emailErr);
          }
        })();
      } catch (err) {
        console.error("POST /api/bom-approvals/:id/approve error:", err);
        res.status(500).json({ message: "Failed to approve BOM version" });
      }
    }
  );

  // POST /api/bom-approvals/:id/reject - Reject a BOM version
  app.post(
    "/api/bom-approvals/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body;
        await query(
          "UPDATE boq_versions SET status = 'rejected', rejection_reason = $1, updated_at = NOW() WHERE id = $2",
          [reason, id]
        );

        // Log rejection in history
        try {
          const user = (req as any).user;
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason, created_at)
             VALUES ($1, $2, $3, 'rejected', $4, NOW())`,
            [id, user?.id, user?.fullName || user?.username, reason]
          );
        } catch (hErr) {
          console.warn("Failed to log rejection history:", hErr);
        }
        res.json({ message: "BOM version rejected successfully" });
      } catch (err) {
        console.error("POST /api/bom-approvals/:id/reject error:", err);
        res.status(500).json({ message: "Failed to reject BOM version" });
      }
    }
  );

  // POST /api/bom-approvals/:id/clear - Mark a BOM as cleared (hidden)
  app.post(
    "/api/bom-approvals/:id/clear",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        await query("UPDATE boq_versions SET is_cleared = TRUE WHERE id = $1", [id]);
        res.json({ message: "BOM version cleared successfully" });
      } catch (err) {
        console.error("POST /api/bom-approvals/:id/clear error:", err);
        res.status(500).json({ message: "Failed to clear BOM version" });
      }
    }
  );

  // ==================== PURCHASE TEAM BOM APPROVAL ROUTES ====================

  app.get(
    "/api/purchase-team-bom-approvals",
    authMiddleware,
    requireRole("admin", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const user = (req as any).user;
        // Purchase team views ALL BOM versions that aren't drafts and pending purchase approval
        let queryStr = "SELECT bv.*, bp.name as project_name, bp.client as project_client FROM boq_versions bv LEFT JOIN boq_projects bp ON bv.project_id = bp.id WHERE bv.status != 'draft' AND (bv.purchase_approval_status = 'pending' OR bv.purchase_approval_status IS NULL)";
        const params: any[] = [];
        queryStr += " ORDER BY bv.created_at DESC";

        const result = await query(queryStr, params);
        res.json({ approvals: result.rows });
      } catch (err) {
        console.error("GET /api/purchase-team-bom-approvals error:", err);
        res.status(500).json({ message: "Failed to load" });
      }
    }
  );

  app.post(
    "/api/purchase-team-bom-approvals/:id/approve",
    authMiddleware,
    requireRole("admin", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        await query(
          "UPDATE boq_versions SET purchase_approval_status = 'approved', updated_at = NOW() WHERE id = $1",
          [id]
        );
        res.json({ message: "Purchase team approved version successfully" });
      } catch (err) {
        console.error("POST /api/purchase-team-bom-approvals/:id/approve error:", err);
        res.status(500).json({ message: "Failed to approve" });
      }
    }
  );

  app.post(
    "/api/purchase-team-bom-approvals/:id/reject",
    authMiddleware,
    requireRole("admin", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body;
        await query(
          "UPDATE boq_versions SET purchase_approval_status = 'rejected', purchase_rejection_reason = $1, updated_at = NOW() WHERE id = $2",
          [reason, id]
        );
        res.json({ message: "Purchase team rejected version successfully" });
      } catch (err) {
        console.error("POST /api/purchase-team-bom-approvals/:id/reject error:", err);
        res.status(500).json({ message: "Failed to reject" });
      }
    }
  );

  // POST /api/bom-approvals/:id/approve-edit - Approve an edit request (revert to draft)
  app.post(
    "/api/bom-approvals/:id/approve-edit",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const result = await query(
          "UPDATE boq_versions SET status = 'draft', is_locked = FALSE, updated_at = NOW() WHERE id = $1 AND status = 'edit_requested' RETURNING id",
          [id]
        );

        if (result.rowCount === 0) {
          return res.status(400).json({ message: "Invalid request or version status" });
        }

        // Log approval in history
        try {
          const user = (req as any).user;
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, created_at)
             VALUES ($1, $2, $3, 'edit_approved', NOW())`,
            [id, user?.id, user?.fullName || user?.username]
          );
        } catch (hErr) {
          console.warn("Failed to log approval history:", hErr);
        }
        res.json({ message: "Edit request approved successfully. Version is now draft." });
      } catch (err) {
        console.error("POST /api/bom-approvals/:id/approve-edit error:", err);
        res.status(500).json({ message: "Failed to approve edit request" });
      }
    }
  );

  // POST /api/bom-approvals/:id/reject-edit - Reject an edit request (keep approved)
  app.post(
    "/api/bom-approvals/:id/reject-edit",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body;
        const result = await query(
          "UPDATE boq_versions SET status = 'approved', rejection_reason = $1, updated_at = NOW() WHERE id = $2 AND status = 'edit_requested' RETURNING id",
          [reason, id]
        );

        if (result.rowCount === 0) {
          return res.status(400).json({ message: "Invalid request or version status" });
        }

        // Log rejection in history
        try {
          const user = (req as any).user;
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason, created_at)
             VALUES ($1, $2, $3, 'edit_rejected', $4, NOW())`,
            [id, user?.id, user?.fullName || user?.username, reason]
          );
        } catch (hErr) {
          console.warn("Failed to log rejection history:", hErr);
        }
        res.json({ message: "Edit request rejected successfully." });
      } catch (err) {
        console.error("POST /api/bom-approvals/:id/reject-edit error:", err);
        res.status(500).json({ message: "Failed to reject edit request" });
      }
    }
  );

  // POST /api/bom-approvals/bulk-clear - Mark multiple BOMs as cleared
  app.post(
    "/api/bom-approvals/bulk-clear",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) {
          return res.status(400).json({ message: "No IDs provided" });
        }
        await query("UPDATE boq_versions SET is_cleared = TRUE WHERE id = ANY($1)", [ids]);
        res.json({ message: `${ids.length} BOM(s) cleared successfully` });
      } catch (err) {
        console.error("POST /api/bom-approvals/bulk-clear error:", err);
        res.status(500).json({ message: "Failed to bulk clear BOM versions" });
      }
    }
  );

  // GET /api/boq-versions/:versionId - Get a specific version
  app.get(
    "/api/boq-versions/:versionId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;
        const result = await query("SELECT * FROM boq_versions WHERE id = $1", [versionId]);

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Version not found" });
        }

        const version = result.rows[0];
        try {
          const linkRes = await query("SELECT sketch_plan_id FROM bom_sketch_links WHERE bom_version_id = $1 AND is_active = TRUE LIMIT 1", [versionId]);
          if (linkRes.rows.length > 0) {
            version.linked = true;
            version.linked_sketch_plan_id = linkRes.rows[0].sketch_plan_id;
          }
        } catch (e) {
          console.warn("[boq-versions] Could not check link status", e);
        }

        res.json(version);
      } catch (err) {
        console.error("GET /api/boq-versions/:versionId error", err);
        res.status(500).json({ message: "Failed to fetch version" });
      }
    }
  );

  // New POST route added for snapshots
  app.post("/api/boq-versions/:id/template-snapshot", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { snapshot } = req.body;

      // Updates the specific version with the current template's data
      await query("UPDATE boq_versions SET last_template_snapshot = $1 WHERE id = $2",
        [JSON.stringify(snapshot), id]
      );

      res.json({ message: "Snapshot saved" });
    } catch (err) {
      console.error("POST /api/boq-versions/:id/template-snapshot error", err);
      res.status(500).json({ message: "Failed to save template snapshot" });
    }
  });

  // DELETE /api/boq-versions/:versionId - Delete a version and its items
  app.delete(
    "/api/boq-versions/:versionId",
    authMiddleware,
    async (req: Request, res: Response) => {
      const client = await (query as any).client?.connect?.();
      const { versionId } = req.params;

      try {
        // Get full version record before archiving
        const verRes = await query(`SELECT * FROM boq_versions WHERE id = $1`, [versionId]);
        if (verRes.rows.length === 0) {
          res.status(404).json({ message: "Version not found" });
          if (client && typeof client.release === "function") client.release();
          return;
        }

        const versionData = verRes.rows[0];
        const projectId = versionData.project_id;

        // Archive the version instead of deleting
        const archived = await archiveService.archiveItem('boq_versions', versionId, versionData);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        if (projectId) {
          await recalculateProjectValue(projectId);
        }

        res.json({ message: "Version archived" });
      } catch (err) {
        try {
          await query("ROLLBACK");
        } catch (e) {
          // ignore
        }
        console.error("DELETE /api/boq-versions error", err);
        res.status(500).json({ message: "Failed to delete version" });
      } finally {
        if (client && typeof client.release === "function") client.release();
      }
    },
  );

  // --- BOM RATE CHANGE REQUESTS ---

  // GET /api/bom-rate-changes/all - Fetch rate change requests across every project (used by the admin Approvals modal)
  app.get("/api/bom-rate-changes/all", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { rows } = await query(
        `SELECT r.*, v.version_number 
         FROM bom_rate_change_requests r
         LEFT JOIN boq_versions v ON r.version_id = v.id
         ORDER BY r.created_at DESC`
      );
      res.json({ rateChanges: rows });
    } catch (err) {
      console.error("GET /api/bom-rate-changes/all error", err);
      res.status(500).json({ message: "Failed to fetch rate change requests" });
    }
  });

  // GET /api/bom-rate-changes/:projectId - Fetch rate change requests for a single project
  app.get("/api/bom-rate-changes/:projectId", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { projectId } = req.params;
      const { rows } = await query(
        `SELECT r.*, v.version_number 
         FROM bom_rate_change_requests r
         LEFT JOIN boq_versions v ON r.version_id = v.id
         WHERE r.project_id = $1 ORDER BY r.created_at DESC`,
        [projectId]
      );
      res.json({ rateChanges: rows });
    } catch (err) {
      console.error("GET /api/bom-rate-changes error", err);
      res.status(500).json({ message: "Failed to fetch rate change requests" });
    }
  });

  // POST /api/bom-rate-changes - Create a new rate change request
  app.post("/api/bom-rate-changes", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { project_id, project_name, bom_name, version_id, boq_item_id, product_id, product_name, material_id, material_name, original_rate, requested_rate, remarks } = req.body;
      const requested_by = (req.user as any).id || (req.user as any).username;
      const requested_by_name = (req.user as any).fullName || (req.user as any).username;

      const { rows } = await query(
        `INSERT INTO bom_rate_change_requests (
          project_id, project_name, bom_name, version_id, boq_item_id, product_id, product_name, material_id, material_name, original_rate, requested_rate, remarks, requested_by, requested_by_name, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'pending') RETURNING *`,
        [project_id, project_name, bom_name, version_id, boq_item_id, product_id, product_name, material_id, material_name, original_rate, requested_rate, remarks, requested_by, requested_by_name]
      );
      res.json(rows[0]);
    } catch (err) {
      console.error("POST /api/bom-rate-changes error", err);
      res.status(500).json({ message: "Failed to create rate change request" });
    }
  });

  // POST /api/bom-rate-changes/:id/approve - Approve a rate change
  app.post("/api/bom-rate-changes/:id/approve", authMiddleware, requireRole("admin", "software_team", "product_manager", "finance_team", "pre_sales"), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const approved_by = (req.user as any).id || (req.user as any).username;
      const approved_by_name = (req.user as any).fullName || (req.user as any).username;

      const { rows: updateRows } = await query(
        `UPDATE bom_rate_change_requests SET status = 'approved', approved_by = $1, approved_by_name = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
        [approved_by, approved_by_name, id]
      );

      if (updateRows.length > 0) {
        const reqData = updateRows[0];

        // Update boq_items table_data — scan BOTH materialLines and step11_items
        const { rows: itemRows } = await query(`SELECT table_data FROM boq_items WHERE id = $1`, [reqData.boq_item_id]);
        if (itemRows.length > 0) {
          const tableData = typeof itemRows[0].table_data === 'string' ? JSON.parse(itemRows[0].table_data) : itemRows[0].table_data;
          let updated = false;
          const matchLine = (line: any) => (
            (line.id === reqData.material_id || line.materialId === reqData.material_id || line.name === reqData.material_name || line.title === reqData.material_name) && (line.rate_amendment_status === 'pending' || line.rate_amendment_status === 'draft')
          );
          // Update materialLines
          if (tableData && Array.isArray(tableData.materialLines)) {
            tableData.materialLines = tableData.materialLines.map((line: any) => {
              if (matchLine(line)) {
                line.rate_amendment_status = 'approved';
                updated = true;
              }
              return line;
            });
          }
          // Also update step11_items (manual items)
          if (tableData && Array.isArray(tableData.step11_items)) {
            tableData.step11_items = tableData.step11_items.map((line: any) => {
              if (matchLine(line)) {
                line.rate_amendment_status = 'approved';
                updated = true;
              }
              return line;
            });
          }
          if (updated) {
            await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(tableData), reqData.boq_item_id]);
          }
        }
        // Insert structured history
        await query(
          `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason) 
           VALUES ($1, $2, $3, $4, $5)`,
          [
            reqData.version_id,
            approved_by,
            approved_by_name,
            'Rate Amendment Approved',
            JSON.stringify({
              material_name: reqData.material_name,
              original_rate: reqData.original_rate,
              requested_rate: reqData.requested_rate,
              changed_by: reqData.requested_by_name,
              approved_by: approved_by_name,
              status: 'approved'
            })
          ]
        );
      }

      res.json({ success: true, request: updateRows[0] });
    } catch (err) {
      console.error("POST /api/bom-rate-changes/:id/approve error", err);
      res.status(500).json({ message: "Failed to approve rate change" });
    }
  });

  // POST /api/bom-rate-changes/:id/reject - Reject a rate change
  app.post("/api/bom-rate-changes/:id/reject", authMiddleware, requireRole("admin", "software_team", "product_manager", "finance_team", "pre_sales"), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const rejected_by = (req.user as any).id || (req.user as any).username;
      const rejected_by_name = (req.user as any).fullName || (req.user as any).username;

      const { rows: updateRows } = await query(
        `UPDATE bom_rate_change_requests SET status = 'rejected', approved_by = $1, approved_by_name = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
        [rejected_by, rejected_by_name, id]
      );

      if (updateRows.length > 0) {
        const reqData = updateRows[0];

        // Update boq_items table_data and revert rate — scan BOTH materialLines and step11_items
        const { rows: itemRows } = await query(`SELECT table_data FROM boq_items WHERE id = $1`, [reqData.boq_item_id]);
        if (itemRows.length > 0) {
          const tableData = typeof itemRows[0].table_data === 'string' ? JSON.parse(itemRows[0].table_data) : itemRows[0].table_data;
          let updated = false;
          const matchLine = (line: any) => (
            (line.id === reqData.material_id || line.materialId === reqData.material_id || line.name === reqData.material_name || line.title === reqData.material_name) && (line.rate_amendment_status === 'pending' || line.rate_amendment_status === 'draft')
          );
          const revertLine = (line: any) => {
            line.rate_amendment_status = 'rejected';
            line.rateSqft = reqData.original_rate;
            line.supply_rate = reqData.original_rate;
            line.supplyRate = reqData.original_rate;
            line.rate = reqData.original_rate;
            if (line.requiredQty !== undefined) {
              line.amount = (line.rate || 0) * (line.requiredQty || 0);
            }
            if (line.qty !== undefined) {
              line.amount = (line.rate || 0) * (line.qty || 0);
            }
            updated = true;
            return line;
          };
          // Revert materialLines
          if (tableData && Array.isArray(tableData.materialLines)) {
            tableData.materialLines = tableData.materialLines.map((line: any) => {
              if (matchLine(line)) return revertLine(line);
              return line;
            });
          }
          // Also revert step11_items (manual items)
          if (tableData && Array.isArray(tableData.step11_items)) {
            tableData.step11_items = tableData.step11_items.map((line: any) => {
              if (matchLine(line)) return revertLine(line);
              return line;
            });
          }
          if (updated) {
            await query(`UPDATE boq_items SET table_data = $1 WHERE id = $2`, [JSON.stringify(tableData), reqData.boq_item_id]);
          }
        }
        // Insert structured history
        await query(
          `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason) 
           VALUES ($1, $2, $3, $4, $5)`,
          [
            reqData.version_id,
            rejected_by,
            rejected_by_name,
            'Rate Amendment Rejected',
            JSON.stringify({
              material_name: reqData.material_name,
              original_rate: reqData.original_rate,
              requested_rate: reqData.requested_rate,
              changed_by: reqData.requested_by_name,
              rejected_by: rejected_by_name,
              status: 'rejected'
            })
          ]
        );
      }

      res.json({ success: true, request: updateRows[0] });
    } catch (err) {
      console.error("POST /api/bom-rate-changes/:id/reject error", err);
      res.status(500).json({ message: "Failed to reject rate change" });
    }
  });


  // Pure function: computes the monetary value for a single BOQ item's table_data.
  // This is a verbatim extraction of the per-item math inside recalculateProjectValue —
  // no logic changes, no simplifications.
  function computeItemValue(tableData: any): number {
    if (!tableData) return 0;

    if (typeof tableData.frontend_computed_value === 'number') {
      return tableData.frontend_computed_value;
    }

    let itemRate = 0;
    let baseItemQty = 1;

    if (tableData.materialLines && tableData.targetRequiredQty !== undefined && tableData.configBasis) {
      baseItemQty = parseFloat(tableData.targetRequiredQty) || 1;
      let sumRate = 0;
      if (Array.isArray(tableData.materialLines)) {
        const base = parseFloat(tableData.configBasis?.baseRequiredQty) || 1;
        tableData.materialLines.forEach((line: any) => {
          if (!line) return;
          const lineQty = parseFloat(line.perUnitQty || line.qty || line.baseQty || 0);
          const r = parseFloat(line.rate || (line.supplyRate + line.installRate) || 0);
          if (base > 0) {
            sumRate += (lineQty / base) * r;
          }
        });
      }
      if (Array.isArray(tableData.step11_items)) {
        tableData.step11_items.forEach((item: any) => {
          const q = parseFloat(item.qty) || 0;
          const sr = parseFloat(item.supply_rate || item.rate || 0);
          const ir = parseFloat(item.install_rate) || 0;
          if (baseItemQty > 0) {
            sumRate += (q / baseItemQty) * (sr + ir);
          }
        });
      }
      itemRate = sumRate;
    } else {
      const items = tableData.step11_items || [];
      if (Array.isArray(items)) {
        items.forEach((item: any) => {
          const q = parseFloat(item.qty) || 0;
          const sr = parseFloat(item.supply_rate || item.rate || 0);
          const ir = parseFloat(item.install_rate) || 0;
          itemRate += (sr + ir);
          baseItemQty = q;
        });
      }
    }

    const isLumpSum = tableData.is_lump_sum || (tableData.finalize_unit || "").toLowerCase() === 'ls';
    let displayQty = baseItemQty;
    if (isLumpSum) {
      displayQty = 1;
    } else if (tableData.finalize_qty !== undefined && tableData.finalize_qty !== null && tableData.finalize_qty !== "") {
      displayQty = parseFloat(tableData.finalize_qty) || 0;
    }

    const baseTotalValue = itemRate * displayQty;

    let overrideRateRaw = 0;
    if (tableData.finalize_override_rate !== undefined && tableData.finalize_override_rate !== null && tableData.finalize_override_rate !== "") {
      overrideRateRaw = parseFloat(tableData.finalize_override_rate) || 0;
    }

    const overrideType = tableData.finalize_override_type || "value";
    let overrideTotalVal = baseTotalValue;

    if (overrideRateRaw !== 0) {
      if (overrideType === "percentage") {
        const markup = (itemRate * overrideRateRaw / 100) * displayQty;
        overrideTotalVal = baseTotalValue + markup;
      } else {
        overrideTotalVal = overrideRateRaw * displayQty;
      }
    }

    return overrideTotalVal;
  }

  // Helper function to update project_value in boq_projects table
  async function recalculateProjectValue(projectId: string, versionId?: string) {
    try {
      // 1. Determine which version to calculate
      let targetVersionId = versionId;
      if (!targetVersionId) {
        const versionResult = await query(
          `SELECT id FROM boq_versions WHERE project_id = $1 ORDER BY version_number DESC LIMIT 1`,
          [projectId],
        );
        if (versionResult.rows.length === 0) {
          await query(`UPDATE boq_projects SET project_value = '0', updated_at = NOW() WHERE id = $1`, [projectId]);
          return;
        }
        targetVersionId = versionResult.rows[0].id;
      }

      const archivedIds = await archiveService.getArchivedItemIds('boq_items');
      const trashedIds = await archiveService.getTrashedItemIds('boq_items');
      const excludedIds = [...archivedIds, ...trashedIds];

      // We no longer sum computed_value to overwrite the version's project_value.
      // The frontend FinalizeBoq.tsx is the sole source of truth and syncs the 
      // exact calculated value (including custom columns) to the version table.

      const verRes = await query(`SELECT project_value FROM boq_versions WHERE id = $1`, [targetVersionId]);
      const totalValue = parseFloat(verRes.rows[0]?.project_value) || 0;

      // 3. Sync the main project value.
      // Prefer the version that was just synced (targetVersionId) since the
      // frontend pushed the exact calculated value to it. Only override with
      // a different "final" version's value if one exists.
      const finalVerResult = await query(`
         SELECT project_value 
         FROM boq_versions 
         WHERE project_id = $1 AND (status = 'approved' OR is_last_final = TRUE)
         ORDER BY is_last_final DESC NULLS LAST, version_number DESC 
         LIMIT 1
      `, [projectId]);

      // Use the active version's value by default
      let consolidatedValue = totalValue.toString();
      if (finalVerResult.rows.length > 0) {
        // If the final version has a real value, use it — but only if we weren't
        // explicitly syncing a different version right now.
        const finalVal = parseFloat(finalVerResult.rows[0].project_value) || 0;
        if (finalVal > 0) {
          consolidatedValue = finalVal.toString();
        }
      }
      await query(
        `UPDATE boq_projects SET project_value = $1, updated_at = NOW() WHERE id = $2`,
        [consolidatedValue, projectId],
      );

      console.log(`[recalculateProjectValue] Done for project ${projectId}. Final value: ${consolidatedValue}`);
    } catch (err) {
      console.error(`[recalculateProjectValue] ERROR for project ${projectId}:`, err);
      throw err; // Re-throw to catch in parent route
    }
  }

  // The Sketch <-> BOM sync recalculates an item's stored value when it changes a quantity;
  // it uses this same calculator instead of keeping its own copy.
  bomSketchSync.registerValueComputer(computeItemValue);

  // POST /api/sketch-plans/:id/load-to-boq - Convert Sketch Plan items directly to BOQ
  app.post(
    "/api/sketch-plans/:id/load-to-boq",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id: sketchId } = req.params;
        const { projectId, versionId, link } = req.body;
        const userId = (req as any).user?.id;

        if (!projectId) {
          return res.status(400).json({ message: "Project ID is required" });
        }

        // 1. Convert Sketch Items to BOQ format using shared utility
        const boqItems = await convertSketchToBoqItems(sketchId);

        // 2. Ensure we have a target version
        let targetVersionId = versionId;
        if (!targetVersionId || targetVersionId === "new") {
          const maxVerRes = await query(
            `SELECT COALESCE(MAX(version_number), 0) as max_ver FROM boq_versions WHERE project_id = $1`,
            [projectId]
          );
          const nextVersion = (maxVerRes.rows[0]?.max_ver || 0) + 1;
          targetVersionId = `ver-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

          await query(
            `INSERT INTO boq_versions (id, project_id, version_number, status, type, created_at, updated_at)
             VALUES ($1, $2, $3, 'draft', 'bom', NOW(), NOW())`,
            [targetVersionId, projectId, nextVersion]
          );
        }

        // 5. Batch Insert/Update BOQ items — de-dupe against bom_item_sketch_item_map
        const maxSortOrderResult = await query(`SELECT MAX(sort_order) as max_sort_order FROM boq_items WHERE version_id = $1`, [targetVersionId]);
        let currentSortOrder = (maxSortOrderResult.rows[0]?.max_sort_order || 0) + 1;

        // Which BOM item in the target version already belongs to which sketch item: the mapping
        // table plus the sketch_item_id carried in table_data (a copied version has the latter
        // but no mapping rows). Without the second source a copied version got duplicates here.
        const { index: sketchIndex } = await bomSketchSync.buildSketchIndexForVersion(targetVersionId);

        for (const tDataRaw of boqItems) {
          const sketchItemId = tDataRaw.sketch_item_id;
          // Record what the sketch looked like at this moment, the baseline the live sync compares against.
          const tData = { ...tDataRaw, sketch_sync_snapshot: bomSketchSync.buildSketchSnapshot(tDataRaw) };
          let existingBoqItemId: string | null = null;

          if (sketchItemId) existingBoqItemId = sketchIndex.get(sketchItemId) || null;

          if (existingBoqItemId) {
            await query(
              `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
              [JSON.stringify(tData), computeItemValue(tData), existingBoqItemId]
            );
            if (sketchItemId) {
              try {
                await query(
                  `INSERT INTO bom_item_sketch_item_map (id, boq_item_id, sketch_item_id, created_at)
                   VALUES ($1, $2, $3, NOW())
                   ON CONFLICT (sketch_item_id) DO UPDATE SET boq_item_id = EXCLUDED.boq_item_id, created_at = NOW()`,
                  [`bm-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`, existingBoqItemId, sketchItemId]
                );
              } catch (e) {
                console.error("[load-to-boq] mapping repair error:", e);
              }
            }
          } else {
            const itemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            await query(
              `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, user_added, sort_order, computed_value, created_at)
               VALUES ($1, $2, $3, $4, $5, true, $6, $7, NOW())`,
              [itemId, projectId, (tData.product_name || "Custom Item").substring(0, 50), JSON.stringify(tData), targetVersionId, currentSortOrder++, computeItemValue(tData)]
            );

            if (sketchItemId) {
              const mapId = `bm-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
              try {
                await query(
                  `INSERT INTO bom_item_sketch_item_map (id, boq_item_id, sketch_item_id, created_at)
                   VALUES ($1, $2, $3, NOW())
                   ON CONFLICT (sketch_item_id) DO UPDATE SET boq_item_id = EXCLUDED.boq_item_id, created_at = NOW()`,
                  [mapId, itemId, sketchItemId]
                );
              } catch (e) {
                console.error("[load-to-boq] mapping error:", e);
              }
            }
          }
        }

        console.log(`[load-to-boq] Starting recalculateProjectValue for project ${projectId}, version ${targetVersionId}`);
        await recalculateProjectValue(projectId, targetVersionId);

        // Optional linking
        if (link) {
          await bomSketchSync.linkVersionToSketchPlan(targetVersionId, sketchId, userId);
        }

        console.log(`[load-to-boq] Successfully loaded ${boqItems.length} items to BOQ`);
        res.json({ message: `Successfully loaded ${boqItems.length} items to BOQ`, count: boqItems.length, versionId: targetVersionId });
      } catch (err: any) {
        console.error("POST /api/sketch-plans/:id/load-to-boq ERROR:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);
        const errorStack = err instanceof Error ? err.stack : "No stack trace";

        try {
          fs.appendFileSync(path.join(process.cwd(), "conversion_errors.log"),
            `[${new Date().toISOString()}] ERROR: ${errorMsg}\nStack: ${errorStack}\n\n`
          );
        } catch (e) { console.error("Failed to write to conversion_errors.log", e); }

        res.status(500).json({
          message: "Failed to load sketch plan to BOQ",
          error: errorMsg,
          details: errorStack
        });
      }
    }
  );

  // ====== BOQ ITEMS ROUTES ======

  // POST /api/boq-items - Save a new BOQ item (captured from estimator Step 9)
  app.post(
    "/api/boq-items",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { project_id, version_id, estimator, table_data } = req.body;
        console.log("POST /api/boq-items received:", {
          project_id,
          version_id,
          estimator,
          table_data_keys: table_data ? Object.keys(table_data) : null,
        });

        if (!project_id || !estimator || !table_data) {
          console.error("Missing required fields:", {
            has_project_id: !!project_id,
            has_estimator: !!estimator,
            has_table_data: !!table_data,
          });
          res.status(400).json({
            message: "project_id, estimator, and table_data are required",
          });
          return;
        }

        // Server-side enforcement of the read-only state the UI already shows:
        // nothing may be ADDED to a locked / submitted / approved version.
        if (version_id) {
          const targetVerState = await getVersionState(version_id);
          if (isVersionFrozen(targetVerState)) {
            res.status(409).json({
              message: "This version is locked or approved. Request an edit before adding items.",
              code: "VERSION_LOCKED",
            });
            return;
          }
        }

        const itemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        console.log("Creating BOQ item with ID:", itemId);

        // Determine the next sort_order for this version
        const maxSortOrderResult = await query(
          `SELECT MAX(sort_order) as max_sort_order FROM boq_items WHERE version_id = $1`,
          [version_id],
        );
        const nextSortOrder = (maxSortOrderResult.rows[0]?.max_sort_order || 0) + 1;

        await query(
          `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, user_added, sort_order, computed_value, created_at)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7, NOW())`,
          [
            itemId,
            project_id,
            estimator,
            JSON.stringify(table_data),
            version_id || null,
            nextSortOrder,
            computeItemValue(table_data),
          ],
        );

        // Recalculate project value
        await recalculateProjectValue(project_id, version_id);

        if (version_id) {
          const userObj = (req.user as any) || {};
          const itemName = table_data.product_name || table_data.item || table_data.name || table_data.category_name || "Unknown Item";
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [version_id, userObj.id || 'system', userObj.fullName || userObj.username || 'System', 'ADDED', req.body.reason || null, itemId, itemName]
          );
        }

        // Confirm row persisted by selecting it back
        try {
          const check = await query(
            `SELECT id, project_id, version_id, estimator, table_data, user_added, sort_order, created_at FROM boq_items WHERE id = $1`,
            [itemId],
          );
          const inserted = check.rows[0];
          console.log("BOQ item created successfully (db):", {
            id: inserted?.id,
            project_id: inserted?.project_id,
            version_id: inserted?.version_id,
            estimator: inserted?.estimator,
            user_added: inserted?.user_added,
            sort_order: inserted?.sort_order,
            created_at: inserted?.created_at,
          });
        } catch (e) {
          console.warn("Could not verify inserted BOQ item:", e);
        }

        // Sync to Sketch if linked (non-blocking)
        bomSketchSync.syncBoqItemToSketch(itemId, table_data).catch(err => console.error("Sync to sketch failed:", err));

        const responseData = {
          id: itemId,
          project_id,
          version_id,
          estimator,
          table_data,
          sort_order: nextSortOrder,
        };

        res.json(responseData);
      } catch (err) {
        console.error("POST /api/boq-items error", err);
        console.error("Error details:", {
          message: (err as any)?.message,
          code: (err as any)?.code,
          detail: (err as any)?.detail,
          stack: (err as any)?.stack,
        });
        res.status(500).json({
          message: "Failed to save BOQ item",
          error: (err as any)?.message
        });
      }
    },
  );

  // POST /api/boq-items/batch - Batch save multiple BOQ items
  app.post(
    "/api/boq-items/batch",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { project_id, version_id, items } = req.body;

        if (!project_id || !Array.isArray(items)) {
          res.status(400).json({ message: "project_id and items array are required" });
          return;
        }

        if (version_id) {
          const batchVerState = await getVersionState(version_id);
          if (isVersionFrozen(batchVerState)) {
            res.status(409).json({
              message: "This version is locked or approved. Request an edit before importing items.",
              code: "VERSION_LOCKED",
            });
            return;
          }
        }

        console.log(`Processing batch import of ${items.length} items for project ${project_id}`);

        // Get starting sort order
        const maxSortOrderResult = await query(
          `SELECT MAX(sort_order) as max_sort_order FROM boq_items WHERE version_id = $1`,
          [version_id],
        );
        let currentSortOrder = (maxSortOrderResult.rows[0]?.max_sort_order || 0) + 1;

        // Fetch existing items for deduplication
        const existingItemsRes = await query(`SELECT table_data FROM boq_items WHERE version_id = $1`, [version_id]);
        const existingSet = new Set();
        for (const row of existingItemsRes.rows) {
          const td = typeof row.table_data === 'string' ? JSON.parse(row.table_data) : row.table_data;
          if (td) delete td.created_at;
          existingSet.add(JSON.stringify(td));
        }

        const results = [];
        for (const item of items) {
          const td = { ...(item.table_data || {}) };
          if (td) delete td.created_at;
          const key = JSON.stringify(td);

          if (existingSet.has(key)) {
            console.log(`[batch] Skipping duplicate item: ${item.estimator}`);
            continue;
          }
          existingSet.add(key);

          const itemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${Math.random().toString(36).substr(2, 9)}`;
          await query(
            `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, user_added, sort_order, computed_value, created_at)
             VALUES ($1, $2, $3, $4, $5, true, $6, $7, NOW())`,
            [
              itemId,
              project_id,
              item.estimator || "General",
              JSON.stringify(item.table_data),
              version_id || null,
              currentSortOrder++,
              computeItemValue(item.table_data),
            ],
          );
          results.push({ id: itemId, itemName: item.table_data?.product_name || item.table_data?.category_name || "Unknown Item" });
        }

        // Recalculate project value once after all items are added
        await recalculateProjectValue(project_id, version_id);

        if (version_id && results.length > 0) {
          const userObj = (req.user as any) || {};
          const userId = userObj.id || 'system';
          const userFull = userObj.fullName || userObj.username || 'System';

          for (const resItem of results) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
              [version_id, userId, userFull, 'ADDED', resItem.id, resItem.itemName]
            );
          }
        }

        res.status(201).json({ message: "Batch items saved successfully", count: items.length });
      } catch (err) {
        console.error("POST /api/boq-items/batch error", err);
        res.status(500).json({
          message: "Failed to batch save BOQ items",
          error: (err as any)?.message,
          stack: (err as any)?.stack
        });
      }
    },
  );

  // GET /api/boq-items/finalized - Fetch ALL finalized items
  app.get(
    "/api/boq-items/finalized",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const result = await query(
          `SELECT id, project_id, version_id, estimator, table_data, created_at 
           FROM boq_items 
           WHERE (table_data::jsonb)->>'is_finalized' = 'true'
           ORDER BY sort_order ASC, created_at DESC`
        );
        const items = result.rows.map((row: any) => ({
          id: row.id,
          project_id: row.project_id,
          version_id: row.version_id,
          estimator: row.estimator,
          table_data: typeof row.table_data === "string" ? JSON.parse(row.table_data) : row.table_data,
          created_at: row.created_at,
        }));
        res.json({ items });
      } catch (err) {
        console.error("GET /api/boq-items/finalized error", err);
        res.status(500).json({ message: "Failed to fetch finalized items" });
      }
    },
  );

  // ==================== BOQ COMMENTS ROUTES ====================

  // GET /api/boq-comments/:versionId - Get comments for a BOM version
  app.get("/api/boq-comments/:versionId", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { versionId } = req.params;
      const user = (req as any).user;
      // Server-side visibility filter:
      // Return a comment if:
      //   1. visible_to is NULL or empty (visible to everyone), OR
      //   2. the requesting user's username is in visible_to (tagged), OR
      //   3. the requesting user is the sender (user_id = user.id)
      const result = await query(
        `SELECT id, version_id, product_id, item_id, user_id, user_full_name, comment_text, version_number, visible_to, read_by, parent_id, reply_to_text, reply_to_user, created_at, updated_at
         FROM bom_comments
         WHERE version_id = $1
           AND (
             visible_to IS NULL
             OR visible_to = '{}'
             OR cardinality(visible_to) = 0
             OR $2 = ANY(visible_to)
             OR user_id = $3
           )
         ORDER BY created_at ASC`,
        [versionId, user.username, user.id]
      );
      res.json({ comments: result.rows });
    } catch (err) {
      console.error("GET /api/boq-comments error", err);
      res.status(500).json({ message: "Failed to load comments" });
    }
  });

  // POST /api/boq-comments - Save a new comment
  app.post("/api/boq-comments", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { version_id, product_id, item_id, comment_text, version_number, visible_to, parent_id, reply_to_text, reply_to_user } = req.body;

      if (!version_id || !comment_text) {
        return res.status(400).json({ message: "version_id and comment_text are required" });
      }

      const result = await query(
        `INSERT INTO bom_comments (version_id, product_id, item_id, user_id, user_full_name, comment_text, version_number, visible_to, read_by, parent_id, reply_to_text, reply_to_user, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
         RETURNING *`,
        [
          version_id,
          product_id || null,
          item_id || null,
          user.id,
          user.fullName || user.username,
          comment_text,
          version_number || 1,
          visible_to || [],
          [user.id], // Auto-mark as read by sender
          parent_id || null,
          reply_to_text || null,
          reply_to_user || null
        ]
      );

      const savedComment = result.rows[0];

      // ── Email tagged users ──────────────────────────────────────
      if (visible_to && visible_to.length > 0) {
        try {
          // Fetch usernames→email mapping for tagged users
          const taggedUsersResult = await query(
            `SELECT username, email, full_name FROM users WHERE username = ANY($1)`,
            [visible_to]
          );
          const taggedUsersWithEmail = taggedUsersResult.rows.filter((u: any) => u.email);

          if (taggedUsersWithEmail.length > 0) {
            // Get version/project context for email body
            const versionResult = await query(
              `SELECT bv.version_number, bp.name AS project_name
               FROM boq_versions bv
               LEFT JOIN boq_projects bp ON bv.project_id = bp.id
               WHERE bv.id = $1 LIMIT 1`,
              [version_id]
            );
            const vCtx = versionResult.rows[0];

            // Determine thread name
            let threadName = "Overall Version Discussion";
            if (product_id) {
              const itemRes = await query(`SELECT estimator FROM boq_items WHERE id = $1 LIMIT 1`, [product_id]);
              if (itemRes.rows[0]) threadName = itemRes.rows[0].estimator || "Product Discussion";
            } else if (item_id) {
              const productId = String(item_id).split('_')[0];
              const itemRes = await query(`SELECT estimator FROM boq_items WHERE id = $1 LIMIT 1`, [productId]);
              if (itemRes.rows[0]) threadName = `${itemRes.rows[0].estimator} (Material Discussion)`;
            }

            await sendCommentMentionEmail(
              taggedUsersWithEmail.map((u: any) => u.email),
              {
                mentionedNames: taggedUsersWithEmail.map((u: any) => u.full_name || u.username),
                senderName: user.fullName || user.username,
                commentText: comment_text,
                threadName,
                projectName: vCtx?.project_name,
                versionNumber: vCtx?.version_number,
              }
            );
          }
        } catch (emailErr) {
          console.error("[EMAIL] Failed to send mention notification:", emailErr);
          // Don't block the response — email failure is non-critical
        }
      }
      // ────────────────────────────────────────────────────────────

      res.status(201).json({ comment: savedComment });
    } catch (err) {
      console.error("POST /api/boq-comments error", err);
      res.status(500).json({ message: "Failed to save comment" });
    }
  });

  // PATCH /api/boq-comments/:id/read - Mark comment as read
  app.patch("/api/boq-comments/:id/read", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { id } = req.params;

      await query(
        `UPDATE bom_comments SET read_by = array_append(read_by, $1) 
         WHERE id = $2 AND NOT ($1 = ANY(read_by))`,
        [user.id, id]
      );

      res.json({ success: true });
    } catch (err) {
      console.error("PATCH /api/boq-comments/read error", err);
      res.status(500).json({ message: "Failed to mark comment as read" });
    }
  });

  // PATCH /api/boq-comments/read-all/:versionId - Mark all comments in a context as read
  app.patch("/api/boq-comments/read-all/:versionId", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { versionId } = req.params;
      const { itemId } = req.body;

      let q = `UPDATE bom_comments SET read_by = array_append(read_by, $1) 
               WHERE version_id = $2 AND NOT ($1 = ANY(read_by))`;
      const params: any[] = [user.id, versionId];

      if (itemId) {
        q += ` AND (item_id = $3 OR product_id = $3)`;
        params.push(itemId);
      } else {
        q += ` AND item_id IS NULL AND product_id IS NULL`;
      }

      await query(q, params);
      res.json({ success: true });
    } catch (err) {
      console.error("PATCH /api/boq-comments/read-all error", err);
      res.status(500).json({ message: "Failed to mark all as read" });
    }
  });

  // GET /api/boq-items/version/:versionId - Fetch BOQ items for a specific version
  app.get(
    "/api/boq-items/version/:versionId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { versionId } = req.params;

        const result = await query(
          `SELECT id, project_id, version_id, estimator, table_data, copied_from_item_id, created_at 
         FROM boq_items 
         WHERE version_id = $1 AND user_added = true 
         ORDER BY sort_order ASC, created_at ASC`, // Added sort_order
          [versionId],
        );

        const archivedIds = await archiveService.getArchivedItemIds('boq_items');
        const trashedIds = await archiveService.getTrashedItemIds('boq_items');

        const rawItems = result.rows
          .filter((row: any) => !(new Set(archivedIds)).has(row.id) && !(new Set(trashedIds)).has(row.id))
          .map((row: any) => ({
            id: row.id,
            project_id: row.project_id,
            version_id: row.version_id,
            estimator: row.estimator,
            table_data:
              typeof row.table_data === "string"
                ? JSON.parse(row.table_data)
                : row.table_data,
            copied_from_item_id: row.copied_from_item_id,
            created_at: row.created_at,
          }));

        const items = rawItems;

        res.json({ items });
      } catch (err) {
        console.error("GET /api/boq-items/version error", err);
        res.status(500).json({ message: "Failed to fetch BOQ items" });
      }
    },
  );

  // GET /api/boq-items/:id/dimensions - Fetch the Sketch a Plan dimensions (L x W x H) saved for this BOM item
  app.get(
    "/api/boq-items/:id/dimensions",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;

        const itemRes = await query(
          "SELECT table_data FROM boq_items WHERE id = $1 LIMIT 1",
          [id]
        );
        if (itemRes.rows.length === 0) {
          res.status(404).json({ message: "BOM item not found" });
          return;
        }

        let tableData = itemRes.rows[0].table_data;
        if (typeof tableData === "string") {
          try { tableData = JSON.parse(tableData); } catch { tableData = {}; }
        }

        let sketchItemId = tableData?.sketch_item_id || null;

        // Fall back to the BOM<->Sketch mapping table if the item's
        // table_data doesn't carry the sketch_item_id directly.
        if (!sketchItemId) {
          const mapRes = await query(
            "SELECT sketch_item_id FROM bom_item_sketch_item_map WHERE boq_item_id = $1 LIMIT 1",
            [id]
          );
          if (mapRes.rows.length > 0) {
            sketchItemId = mapRes.rows[0].sketch_item_id;
          }
        }

        if (!sketchItemId) {
          res.json({ found: false });
          return;
        }

        const dimRes = await query(
          `SELECT item_name, length, width, height, dimension_unit, dimensions, unit
           FROM sketch_plan_items WHERE id = $1 LIMIT 1`,
          [sketchItemId]
        );

        if (dimRes.rows.length === 0) {
          res.json({ found: false });
          return;
        }

        const row = dimRes.rows[0];
        const hasBasicDims = row.length !== null || row.width !== null || row.height !== null;

        // The `dimensions` column holds sub-dimensions (e.g. multiple walls
        // under one item) as a JSON array of {length, width, height, note}.
        // Depending on the column type it may come back already parsed
        // (jsonb) or as a raw string (text) — handle both safely.
        let parsedDimensions: any = row.dimensions;
        if (typeof parsedDimensions === "string") {
          try { parsedDimensions = JSON.parse(parsedDimensions); } catch { parsedDimensions = null; }
        }

        res.json({
          found: hasBasicDims || (Array.isArray(parsedDimensions) && parsedDimensions.length > 0),
          item_name: row.item_name,
          length: row.length !== null ? Number(row.length) : null,
          width: row.width !== null ? Number(row.width) : null,
          height: row.height !== null ? Number(row.height) : null,
          dimension_unit: row.dimension_unit || "ft",
          dimensions: parsedDimensions || null,
          unit: row.unit || null,
        });
      } catch (err) {
        console.error("GET /api/boq-items/:id/dimensions error", err);
        res.status(500).json({ message: "Failed to fetch dimensions" });
      }
    }
  );

  // POST /api/boq-items/refresh - Sync all items in a version with master library (atomic)
  app.post(
    "/api/boq-items/refresh",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales"),
    async (req: Request, res: Response) => {
      try {
        const { version_id } = req.body;
        if (!version_id) return res.status(400).json({ message: "version_id is required" });

        console.log(`[RefreshBOM] Starting atomic refresh for version: ${version_id}`);

        // 1. Fetch current items
        const currentItemsRes = await query(
          "SELECT id, estimator, table_data FROM boq_items WHERE version_id = $1",
          [version_id]
        );
        const currentItems = currentItemsRes.rows;

        // 2. Fetch Master Data
        const [prodRes, matRes] = await Promise.all([
          query(`
            SELECT 
              p.id, 
              p.name, 
              c.name as category, 
              c.name as category_name, 
              p.hsn_code, 
              p.sac_code 
            FROM products p
            LEFT JOIN (
              SELECT DISTINCT ON (LOWER(TRIM(name))) name, category
              FROM material_subcategories
              ORDER BY LOWER(TRIM(name)), (CASE WHEN category = 'Demolishing' THEN 1 ELSE 0 END) ASC, created_at DESC
            ) s ON LOWER(TRIM(p.subcategory)) = LOWER(TRIM(s.name))
            LEFT JOIN material_categories c ON LOWER(TRIM(s.category)) = LOWER(TRIM(c.name))
          `),
          query("SELECT id, name, category, rate FROM materials")
        ]);

        const prodMap = new Map(prodRes.rows.map(p => [String(p.id), p]));
        const matMap = new Map(matRes.rows.map(m => [String(m.id), m]));
        const matByNameMap = new Map(matRes.rows.map(m => [String(m.name).toLowerCase().trim(), m]));

        const changeLog: any[] = [];
        const updates: { id: any, table_data: any }[] = [];

        // 3. Process Reconcilliation
        for (const item of currentItems) {
          let td = typeof item.table_data === 'string' ? JSON.parse(item.table_data) : item.table_data;
          let hasChanges = false;
          const itemName = td.product_name || td.item || td.name || item.estimator || "Unknown Item";

          // A. Resolve Product Category
          if (td.product_id) {
            const masterProd = prodMap.get(String(td.product_id));
            if (masterProd) {
              const latestCat = (masterProd.category_name || masterProd.category || "").trim();
              const currentCat = (td.category_name || td.category || "").trim();

              if (latestCat && (!currentCat || currentCat.toLowerCase() !== latestCat.toLowerCase())) {
                td.category = latestCat;
                td.category_name = latestCat;
                hasChanges = true;
                changeLog.push({ itemName, field: "Category", from: currentCat || "None", to: latestCat });
              }
            }
          }

          // B. Resolve Material Lines Categories/Rates
          if (Array.isArray(td.materialLines)) {
            td.materialLines = td.materialLines.map((line: any) => {
              const mId = line.id || line.material_id;
              const masterMat = matMap.get(String(mId)) || matByNameMap.get(String(line.name || line.title || "Material").toLowerCase().trim());
              if (masterMat) {
                const latestCat = (masterMat.category || "").trim();
                const currentCat = ((line as any).category || "").trim();
                if (latestCat && (!currentCat || currentCat.toLowerCase() !== latestCat.toLowerCase())) {
                  hasChanges = true;
                  changeLog.push({ itemName: `${itemName} > ${line.name || line.title || "Material"}`, field: "Material Category", from: currentCat || "None", to: latestCat });
                  return { ...line, category: latestCat };
                }
              }
              return line;
            });
          }

          // C. Resolve Step11 items (Manual/Finalized)
          if (Array.isArray(td.step11_items)) {
            td.step11_items = td.step11_items.map((line: any) => {
              const mId = line.id || line.material_id;
              const masterMat = matMap.get(String(mId)) || matByNameMap.get(String(line.title || line.name || "Item").toLowerCase().trim());
              if (masterMat) {
                const latestCat = (masterMat.category || "").trim();
                const currentCat = ((line as any).category || "").trim();
                if (latestCat && (!currentCat || currentCat.toLowerCase() !== latestCat.toLowerCase())) {
                  hasChanges = true;
                  changeLog.push({ itemName: `${itemName} > ${line.title || line.name || "Item"}`, field: "Item Category", from: currentCat || "None", to: latestCat });
                  return { ...line, category: latestCat };
                }
              }
              return line;
            });
          }

          if (hasChanges) {
            updates.push({ id: item.id, table_data: td });
          }
        }

        // 4. Atomic Database Updates
        if (updates.length > 0) {
          await query("BEGIN");
          for (const u of updates) {
            await query("UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3", [JSON.stringify(u.table_data), computeItemValue(u.table_data), u.id]);
          }
          await query("COMMIT");
          console.log(`[RefreshBOM] Applied ${updates.length} updates.`);
        }

        res.json({ success: true, updatedCount: updates.length, changeLog });

      } catch (err) {
        await query("ROLLBACK");
        console.error("POST /api/boq-items/refresh error", err);
        res.status(500).json({ message: "Refresh failed", error: (err as any).message });
      }
    }
  );

  // GET /api/boq-items/history/:productName - Fetch product usage history across projects
  app.get(
    "/api/boq-items/history/:productName",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { productName } = req.params;

        console.log(`[HistoryAPI] Fetching history for: "${productName}"`);
        const result = await query(
          `SELECT bi.id, p.name as project_name, 
                  (bi.table_data::jsonb->>'category') as project_area,
                  bi.table_data, bi.created_at
           FROM boq_items bi
           JOIN boq_projects p ON bi.project_id = p.id
           WHERE bi.estimator ILIKE $1 
              OR (bi.table_data::jsonb->>'product_name') ILIKE $1
           ORDER BY bi.created_at DESC
           LIMIT 50`,
          [productName]
        );
        console.log(`[HistoryAPI] Found ${result.rows.length} records`);

        const items = result.rows.map(row => {
          const td = typeof row.table_data === 'string' ? JSON.parse(row.table_data) : row.table_data;
          return {
            id: row.id,
            project_name: row.project_name,
            project_area: row.project_area || td.category || "Main Area",
            table_data: td,
            created_at: row.created_at
          };
        });

        res.json({ items });
      } catch (err) {
        console.error("GET /api/boq-items/history error", err);
        res.status(500).json({ message: "Failed to fetch product history" });
      }
    }
  );

  // PUT /api/boq-items/:id - Update BOM item data
  app.put(
    "/api/boq-items/:id",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "product_manager", "pre_sales", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { table_data: incomingTableData, change_log, changed_fields } = req.body;

        if (!incomingTableData) {
          res.status(400).json({ message: "table_data is required" });
          return;
        }

        // Optional `changed_fields`: when the client says exactly which fields it
        // edited, apply ONLY those onto the row as it is in the database right now,
        // instead of replacing the whole record with the client's copy. The client's
        // copy can be hours old (a tab left open, another user editing the same
        // item), and writing it back whole silently reverts everyone else's newer
        // changes to their old values. Callers that don't send changed_fields keep
        // the previous full-replace behaviour unchanged.
        let table_data = incomingTableData;
        if (changed_fields && typeof changed_fields === "object" && !Array.isArray(changed_fields) && Object.keys(changed_fields).length > 0) {
          const curRes = await query(`SELECT table_data FROM boq_items WHERE id = $1`, [id]);
          if (curRes.rows.length > 0) {
            let cur = curRes.rows[0].table_data;
            if (typeof cur === "string") { try { cur = JSON.parse(cur); } catch { cur = {}; } }
            table_data = { ...(cur || {}), ...changed_fields };
          }
        }
        // Full-replace saves: the browser's copy can predate a sync, so keep the stored sync
        // bookkeeping (sketch link id + last agreed values) instead of the copy's.
        if (table_data === incomingTableData) {
          table_data = await bomSketchSync.preserveSyncMetadata(id, table_data);
        }

        const updateResult = await query(
          "UPDATE boq_items SET table_data = $1, computed_value = $2, created_at = NOW() WHERE id = $3 RETURNING project_id, version_id",
          [JSON.stringify(table_data), computeItemValue(table_data), id]
        );

        // Best-effort: keep the version/project's stored total in sync after
        // this edit. Wrapped so a failure here never blocks or breaks the
        // save that already succeeded above (existing response is unchanged).
        try {
          const row = updateResult.rows[0];
          if (row?.project_id) {
            await recalculateProjectValue(row.project_id, row.version_id || undefined);
          }
        } catch (recalcErr) {
          console.warn("PUT /api/boq-items/:id — recalculateProjectValue failed (non-fatal):", recalcErr);
        }

        // Persist the Change Log entry (if any) the client sent alongside
        // this edit. FinalizeBoq.tsx already builds and sends `change_log`
        // for real, single, human edits (Rate/Qty/Description/Unit/custom
        // column), but this was never being read or written anywhere, so
        // the Change Log dialog always stayed empty. Best-effort and
        // non-blocking, same as the recalculateProjectValue call above —
        // a failure here never blocks or breaks the save that already
        // succeeded.
        try {
          const changeEntries = Array.isArray(change_log) ? change_log : (change_log ? [change_log] : []);
          if (changeEntries.length > 0) {
            const row = updateResult.rows[0];
            const versionId = row?.version_id;
            if (versionId) {
              const userObj = (req.user as any) || {};
              const itemName = table_data?.product_name || table_data?.item || table_data?.name || table_data?.category_name || "Unknown Item";
              for (const entry of changeEntries) {
                if (!entry || entry.field === undefined) continue;
                await query(
                  `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name, field_name, old_value, new_value)
                   VALUES ($1, $2, $3, 'field_changed', $4, $5, $6, $7, $8)`,
                  [
                    versionId,
                    userObj.id || "system",
                    userObj.fullName || userObj.username || "System",
                    id,
                    itemName,
                    entry.field,
                    entry.oldValue === undefined ? null : String(entry.oldValue),
                    entry.newValue === undefined ? null : String(entry.newValue),
                  ]
                );
              }
            }
          }
        } catch (changeLogErr) {
          console.warn("PUT /api/boq-items/:id — writing change_log to boq_history failed (non-fatal):", changeLogErr);
        }

        res.json({ message: "BOM item updated successfully", table_data });

        // Sync to Sketch if linked (non-blocking)
        bomSketchSync.syncBoqItemToSketch(id, table_data).catch(err => console.error("Sync to sketch failed:", err));
      } catch (err) {
        console.error("PUT /api/boq-items/:id error:", err);
        res.status(500).json({ message: "Failed to update BOM item" });
      }
    }
  );

  // ─── Generate BOM: Product Card "Save" / "Save As" ───────────────────────
  // Additive-only endpoints for the new feature. They read/write the SAME
  // boq_items.table_data.step11_items array that "+ Add Item" already
  // writes to (no duplicate storage, no new calculation engine). Existing
  // Add Item / BOM calculation / approval behavior is untouched.

  // POST /api/boq-manual-item-requests - Submit a Save or Save As request
  app.post(
    "/api/boq-manual-item-requests",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { type, boqItemId, itemIndexes, newProductName, items, calculatedResults, productConfig: productConfigBody, fullEdit, addedIndexes, deletedIndexes, editedItems, deletedMaterialIndexes, editedMaterialIndexes } = req.body;
        let productConfig = productConfigBody;

        if (type !== "save" && type !== "save_as") {
          res.status(400).json({ message: "type must be 'save' or 'save_as'" });
          return;
        }

        // ── Full-edit Save: add / edit / delete existing product materials
        // in one bundled approval request. Distinct payload shape from the
        // older additive-only "save" (which only ever sends itemIndexes),
        // so it's handled in its own self-contained branch. ──────────────
        if (type === "save" && fullEdit === true) {
          const addedIdx: number[] = Array.isArray(addedIndexes) ? addedIndexes.map(Number) : [];
          const deletedIdx: number[] = Array.isArray(deletedIndexes) ? deletedIndexes.map(Number) : [];
          const editedList: { index: number; patch: any }[] = Array.isArray(editedItems) ? editedItems : [];
          // Deletions of the product's original/pre-existing materials —
          // these live in tableData.materialLines, a completely separate
          // array/index-space from step11_items, so they're tracked with
          // their own list end-to-end rather than folded into allTouched.
          const deletedMaterialIdx: number[] = Array.isArray(deletedMaterialIndexes) ? deletedMaterialIndexes.map(Number) : [];
          // Edits to the product's original/pre-existing materials — same
          // separate index-space reasoning as deletedMaterialIdx above.
          const editedMaterialList: { index: number; patch: any }[] = Array.isArray(editedMaterialIndexes) ? editedMaterialIndexes : [];
          const allTouched = [...addedIdx, ...deletedIdx, ...editedList.map((e) => Number(e.index))];

          if (!boqItemId || (allTouched.length === 0 && deletedMaterialIdx.length === 0 && editedMaterialList.length === 0)) {
            res.status(400).json({ message: "boqItemId and at least one added, edited, or deleted item are required" });
            return;
          }

          const boqRes = await query(`SELECT id, project_id, version_id, table_data FROM boq_items WHERE id = $1`, [boqItemId]);
          if (boqRes.rowCount === 0) {
            res.status(404).json({ message: "Product card not found" });
            return;
          }
          const boqRow = boqRes.rows[0];
          const tableData = typeof boqRow.table_data === "string" ? JSON.parse(boqRow.table_data) : (boqRow.table_data || {});
          const step11Items: any[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
          const materialLines: any[] = Array.isArray(tableData.materialLines) ? tableData.materialLines : [];

          for (const idx of allTouched) {
            const item = step11Items[idx];
            if (!item) {
              res.status(400).json({ message: `Item index ${idx} not found` });
              return;
            }
            if (item.manualApproval && item.manualApproval.status === "pending") {
              res.status(400).json({ message: "One or more items already have a pending change awaiting approval." });
              return;
            }
          }
          for (const idx of deletedMaterialIdx) {
            const line = materialLines[idx];
            if (!line) {
              res.status(400).json({ message: `Material line ${idx} not found` });
              return;
            }
            if (line.manualApproval && line.manualApproval.status === "pending") {
              res.status(400).json({ message: "One or more materials already have a pending change awaiting approval." });
              return;
            }
          }
          for (const e of editedMaterialList) {
            const idx = Number(e.index);
            const line = materialLines[idx];
            if (!line) {
              res.status(400).json({ message: `Material line ${idx} not found` });
              return;
            }
            if (line.manualApproval && line.manualApproval.status === "pending") {
              res.status(400).json({ message: "One or more materials already have a pending change awaiting approval." });
              return;
            }
          }

          const addedSnapshot = addedIdx.map((idx) => {
            const editPatch = editedList.find(e => Number(e.index) === idx)?.patch || {};
            return { ...step11Items[idx], ...editPatch, _action: "add", _index: idx };
          });
          const deletedSnapshot = deletedIdx.map((idx) => ({ ...step11Items[idx], _action: "delete", _index: idx }));
          const editedSnapshot = editedList.map((e) => {
            const idx = Number(e.index);
            return { ...step11Items[idx], ...(e.patch || {}), _action: "edit", _index: idx, _before: step11Items[idx] };
          });
          // Tagged with _materialIndex (not _index) so approve/reject never
          // confuses a materialLines position with a step11_items position.
          const deletedMaterialSnapshot = deletedMaterialIdx.map((idx) => ({
            ...materialLines[idx], _action: "delete", _source: "materialLine", _materialIndex: idx,
          }));
          const editedMaterialSnapshot = editedMaterialList.map((e) => {
            const idx = Number(e.index);
            return { ...materialLines[idx], ...(e.patch || {}), _action: "edit", _source: "materialLine", _materialIndex: idx, _before: materialLines[idx] };
          });
          const combinedSnapshot = [...addedSnapshot, ...editedSnapshot, ...deletedSnapshot, ...deletedMaterialSnapshot, ...editedMaterialSnapshot];

          const userObj = (req.user as any) || {};
          const requestedBy = userObj.id || "system";
          const requestedByName = userObj.fullName || userObj.username || "System";
          const productName = tableData.product_name || tableData.item || tableData.name || "Unnamed Product";

          const insertResult = await query(
            `INSERT INTO boq_manual_item_requests (
              type, boq_item_id, project_id, version_id, source_product_name, new_product_name,
              item_indexes, items, calculated_results, status, requested_by, requested_by_name
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11)
            RETURNING *`,
            [
              "save",
              boqItemId,
              boqRow.project_id || null,
              boqRow.version_id || null,
              productName,
              null,
              JSON.stringify(allTouched),
              JSON.stringify(combinedSnapshot),
              (deletedMaterialIdx.length > 0 || editedMaterialList.length > 0 || productConfig)
                ? JSON.stringify({
                  ...(deletedMaterialIdx.length > 0 || editedMaterialList.length > 0
                    ? { deletedMaterialIndexes: deletedMaterialIdx, editedMaterialIndexes: editedMaterialList.map(e => Number(e.index)) }
                    : {}),
                  // Product-level Configuration (Unit Type, Description, Dim
                  // A-C, Base Required Qty) edited alongside the item
                  // changes — stored here purely for the approval review
                  // screen and audit trail; see the approve handler below
                  // for where it's actually persisted to product_step3_config.
                  ...(productConfig ? { productConfig } : {}),
                })
                : null,
              requestedBy,
              requestedByName,
            ]
          );
          const request = insertResult.rows[0];

          const editedMaterialIdxSet = new Set(editedMaterialList.map(e => Number(e.index)));
          const updatedStep11 = step11Items.map((it: any, idx: number) => {
            if (!allTouched.includes(idx)) return it;
            const action = addedIdx.includes(idx) ? "add" : deletedIdx.includes(idx) ? "delete" : "edit";
            return { ...it, manualApproval: { status: "pending", requestId: request.id, type: "save", action, submittedAt: new Date().toISOString() } };
          });
          const updatedMaterialLines = materialLines.map((line: any, idx: number) => {
            if (deletedMaterialIdx.includes(idx)) {
              return { ...line, manualApproval: { status: "pending", requestId: request.id, type: "save", action: "delete", submittedAt: new Date().toISOString() } };
            }
            if (editedMaterialIdxSet.has(idx)) {
              return { ...line, manualApproval: { status: "pending", requestId: request.id, type: "save", action: "edit", submittedAt: new Date().toISOString() } };
            }
            return line;
          });
          const updatedTableData = {
            ...tableData,
            step11_items: updatedStep11,
            ...(materialLines.length > 0 ? { materialLines: updatedMaterialLines } : {}),
          };
          await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(updatedTableData), computeItemValue(updatedTableData), boqItemId]);

          if (boqRow.version_id) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
              [boqRow.version_id, requestedBy, requestedByName, "MANUAL_ITEMS_EDIT_SUBMITTED", boqItemId, productName]
            );
          }

          res.json({ request, table_data: updatedTableData });
          return;
        }

        if (!boqItemId || !Array.isArray(itemIndexes) || itemIndexes.length === 0) {
          res.status(400).json({ message: "boqItemId and itemIndexes are required" });
          return;
        }
        if (type === "save_as" && (!newProductName || !String(newProductName).trim())) {
          res.status(400).json({ message: "newProductName is required for Save As" });
          return;
        }
        if (type === "save_as" && !productConfig?.category) {
          res.status(400).json({ message: "Category is required for Save As" });
          return;
        }

        const boqRes = await query(
          `SELECT id, project_id, version_id, table_data FROM boq_items WHERE id = $1`,
          [boqItemId]
        );
        if (boqRes.rowCount === 0) {
          res.status(404).json({ message: "Product card not found" });
          return;
        }
        const boqRow = boqRes.rows[0];
        const tableData = typeof boqRow.table_data === "string" ? JSON.parse(boqRow.table_data) : (boqRow.table_data || {});
        const step11Items: any[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];

        // Server-side validation
        const validIndexes: number[] = [];
        let snapshotItems: any[] = [];

        if (type === "save") {
          // For "save", every index must point to a manual item in step11Items
          // that is not already locked into another pending request.
          for (const idxRaw of itemIndexes) {
            const idx = Number(idxRaw);
            const item = step11Items[idx];
            if (!item || item.manual !== true) continue;
            if (item.manualApproval && item.manualApproval.status === "pending") continue;
            validIndexes.push(idx);
          }
          if (validIndexes.length === 0) {
            res.status(400).json({ message: "No eligible newly added manual items found. They may have already been submitted for approval." });
            return;
          }
          snapshotItems = validIndexes.map(idx => step11Items[idx]);
        } else {
          // For "save_as", we trust the client's full `items` payload because it includes
          // both engine-computed items and any manual additions, forming the full new product.
          if (!Array.isArray(items) || items.length === 0) {
            res.status(400).json({ message: "items array is required for Save As" });
            return;
          }
          snapshotItems = items;
        }

        const userObj = (req.user as any) || {};
        const requestedBy = userObj.id || "system";
        const requestedByName = userObj.fullName || userObj.username || "System";
        const productName = tableData.product_name || tableData.item || tableData.name || "Unnamed Product";

        // For save_as, item_indexes stores the count of items (no specific step11 indexes).
        // For save, validIndexes lists the locked step11 item positions.
        const indexesForDb = type === "save_as"
          ? snapshotItems.map((_: any, i: number) => i)
          : validIndexes;

        const insertResult = await query(
          `INSERT INTO boq_manual_item_requests (
            type, boq_item_id, project_id, version_id, source_product_name, new_product_name,
            item_indexes, items, calculated_results, status, requested_by, requested_by_name
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11)
          RETURNING *`,
          [
            type,
            boqItemId,
            boqRow.project_id || null,
            boqRow.version_id || null,
            productName,
            type === "save_as" ? String(newProductName).trim() : null,
            JSON.stringify(indexesForDb),
            JSON.stringify(snapshotItems),
            calculatedResults ? JSON.stringify({ ...calculatedResults, productConfig }) : null,
            requestedBy,
            requestedByName,
          ]
        );
        const request = insertResult.rows[0];

        // Lock the source items in step11_items so they
        // can't be re-submitted while this approval is pending, and so we
        // can find and delete them when the Save As request is approved.
        const updatedStep11 = step11Items.map((it: any, idx: number) => {
          if (!validIndexes.includes(idx)) return it;
          return { ...it, manualApproval: { status: "pending", requestId: request.id, type, submittedAt: new Date().toISOString() } };
        });
        const updatedTableData = { ...tableData, step11_items: updatedStep11 };
        await query(
          `UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`,
          [JSON.stringify(updatedTableData), computeItemValue(updatedTableData), boqItemId]
        );

        if (boqRow.version_id) {
          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
            [boqRow.version_id, requestedBy, requestedByName, type === "save" ? "MANUAL_ITEMS_SUBMITTED" : "MANUAL_ITEMS_SAVE_AS_SUBMITTED", boqItemId, productName]
          );
        }

        res.json({ request, table_data: updatedTableData });
      } catch (err) {
        console.error("POST /api/boq-manual-item-requests error:", err);
        res.status(500).json({ message: "Failed to submit request", error: (err as any)?.message });
      }
    }
  );

  // GET /api/boq-manual-item-requests - List requests (for the "New Items" approval tab)
  app.get(
    "/api/boq-manual-item-requests",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { status, version_id } = req.query;
        // Generate BOM's status-indicator poll only needs r.* for a single
        // version, scanned frequently (every 15s while pending) — skip the
        // heavy LEFT JOIN + json_agg subquery in that case, since it's only
        // needed by the admin "New Items" approval tab below.
        if (version_id) {
          const result = await query(
            `SELECT r.* FROM boq_manual_item_requests r WHERE r.version_id = $1 ORDER BY r.created_at DESC`,
            [version_id]
          );
          res.json({ requests: result.rows });
          return;
        }
        // LEFT JOIN the source product card so the approvals UI can show the
        // FULL existing product (all its items) alongside the newly added
        // ones, instead of only the newly submitted items in isolation.
        // Fetch the global product items as well so the UI can show the full original product
        // alongside the new items, not just the subset of items that happened to be in the BOQ.
        let sql = `
          SELECT 
            r.*, 
            b.table_data AS source_table_data,
            (
              SELECT json_agg(si.*)
              FROM step11_products sp
              JOIN step11_product_items si ON si.step11_product_id = sp.id
              WHERE sp.product_id::text = (b.table_data->>'product_id')::text
            ) AS global_product_items
          FROM boq_manual_item_requests r 
          LEFT JOIN boq_items b ON b.id::text = r.boq_item_id::text
        `;
        const params: any[] = [];
        if (status && status !== "all") {
          params.push(status);
          sql += ` WHERE r.status = $${params.length}`;
        }
        sql += ` ORDER BY r.created_at DESC`;
        const result = await query(sql, params);
        res.json({ requests: result.rows });
      } catch (err) {
        console.error("GET /api/boq-manual-item-requests error:", err);
        res.status(500).json({ message: "Failed to fetch requests" });
      }
    }
  );

  // GET /api/boq-manual-item-requests/:id - Full detail for one request
  app.get(
    "/api/boq-manual-item-requests/:id",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const result = await query(
          `
          SELECT 
            r.*, 
            b.table_data AS source_table_data,
            (
              SELECT json_agg(si.*)
              FROM step11_products sp
              JOIN step11_product_items si ON si.step11_product_id = sp.id
              WHERE sp.product_id::text = (b.table_data->>'product_id')::text
            ) AS global_product_items
          FROM boq_manual_item_requests r 
          LEFT JOIN boq_items b ON b.id::text = r.boq_item_id::text 
          WHERE r.id = $1
          `,
          [id]
        );
        if (result.rowCount === 0) {
          res.status(404).json({ message: "Request not found" });
          return;
        }
        res.json({ request: result.rows[0] });
      } catch (err) {
        console.error("GET /api/boq-manual-item-requests/:id error:", err);
        res.status(500).json({ message: "Failed to fetch request" });
      }
    }
  );

  // POST /api/boq-manual-item-requests/:id/approve
  app.post(
    "/api/boq-manual-item-requests/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const reqRes = await query(`SELECT * FROM boq_manual_item_requests WHERE id = $1 AND status = 'pending'`, [id]);
        if (reqRes.rowCount === 0) {
          res.status(404).json({ message: "Pending request not found" });
          return;
        }
        const request = reqRes.rows[0];
        const itemIndexes: number[] = Array.isArray(request.item_indexes) ? request.item_indexes : JSON.parse(request.item_indexes || "[]");
        // Product-level Configuration (Unit Type, Description, Dim A-C, Base
        // Required Qty) submitted alongside a fullEdit "save" request — see
        // POST /api/boq-manual-item-requests above. Parsed once here so both
        // the step11_products (Approved) and product_step3_config (draft)
        // updates below can use it.
        let pendingProductConfig: any = null;
        try {
          const parsedCalcResults = typeof request.calculated_results === "string"
            ? JSON.parse(request.calculated_results || "{}")
            : (request.calculated_results || {});
          if (parsedCalcResults && parsedCalcResults.productConfig) {
            pendingProductConfig = parsedCalcResults.productConfig;
          }
        } catch { /* no productConfig on this request — ignore */ }
        const userObj = (req.user as any) || {};
        const approvedBy = userObj.id || "system";
        const approvedByName = userObj.fullName || userObj.username || "System";

        const boqRes = await query(`SELECT id, project_id, version_id, table_data FROM boq_items WHERE id = $1`, [request.boq_item_id]);

        let boqRow;
        let tableData: any = {};
        let step11Items: any[] = [];
        let materialLines: any[] = [];

        if (boqRes.rowCount === 0) {
          if (request.type !== "save_as") {
            res.status(404).json({ message: "Source product card no longer exists" });
            return;
          }
          // For save_as, if the source card is deleted, we can still proceed
          // using the project_id and version_id from the request.
          boqRow = {
            project_id: request.project_id,
            version_id: request.version_id,
          };
        } else {
          boqRow = boqRes.rows[0];
          tableData = typeof boqRow.table_data === "string" ? JSON.parse(boqRow.table_data) : (boqRow.table_data || {});
          step11Items = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
          materialLines = Array.isArray(tableData.materialLines) ? tableData.materialLines : [];
        }

        let createdBoqItemId: string | null = null;

        if (request.type === "save") {
          // Parse the structured snapshot (present for the newer full-edit
          // Save flow: add/edit/delete tags per item). Falls back to plain
          // "every touched item is a fresh add" for the older additive-only
          // Save flow, so nothing already relying on that shape breaks.
          let snapshotByIndex: Record<number, any> = {};
          // Keyed by _materialIndex (materialLines position), separate from
          // snapshotByIndex above (step11_items position) — same index-space
          // split used everywhere else materialLine changes are tracked.
          let snapshotByMaterialIndex: Record<number, any> = {};
          try {
            const parsedSnapshot = Array.isArray(request.items) ? request.items : JSON.parse(request.items || "[]");
            for (const s of parsedSnapshot) {
              if (s && typeof s._index === "number") snapshotByIndex[s._index] = s;
              if (s && s._source === "materialLine" && typeof s._materialIndex === "number") snapshotByMaterialIndex[s._materialIndex] = s;
            }
          } catch { /* legacy requests have no structured snapshot — ignore */ }

          const newItemsToInsert: any[] = [];
          const editedItemsToSync: any[] = [];
          const deletedItemsToSync: any[] = [];
          const deletedIdxSet = new Set<number>();

          const updatedStep11 = step11Items
            .map((it: any, idx: number) => {
              if (!itemIndexes.includes(idx)) return it;
              if (!it.manualApproval || it.manualApproval.requestId !== id) return it;

              const action: string = it.manualApproval.action || "add";
              const snap = snapshotByIndex[idx];

              if (action === "delete") {
                deletedIdxSet.add(idx);
                deletedItemsToSync.push(it);
                return null; // filtered out below — item removed from this product
              }
              if (action === "edit" && snap) {
                const { _action, _index, _before, manualApproval, ...patchedFields } = snap;
                const merged = { ...it, ...patchedFields };
                delete merged.manualApproval;
                editedItemsToSync.push(merged);
                return merged;
              }
              // action === "add" (or legacy requests without an action tag)
              let mergedAdd = { ...it };
              if (snap) {
                const { _action, _index, _before, manualApproval, ...patchedFields } = snap;
                mergedAdd = { ...mergedAdd, ...patchedFields };
              }
              delete mergedAdd.manualApproval;
              newItemsToInsert.push(mergedAdd);
              return { ...mergedAdd, manualApproval: { ...it.manualApproval, status: "approved", decidedAt: new Date().toISOString() } };
            })
            .filter((it: any) => it !== null);

          // Deletions of the product's original/pre-existing materials —
          // these live in tableData.materialLines (a separate array from
          // step11_items), flagged with their own pending manualApproval by
          // the create endpoint. Approving removes them from this card's
          // materialLines and — same as step11 deletions below — from the
          // global product library.
          const updatedMaterialLines = materialLines
            .map((line: any, idx: number) => {
              if (!line?.manualApproval || line.manualApproval.requestId !== id || line.manualApproval.status !== "pending") return line;

              if (line.manualApproval.action === "delete") {
                deletedItemsToSync.push(line);
                return null; // filtered out below — material removed from this product
              }
              if (line.manualApproval.action === "edit") {
                const snap = snapshotByMaterialIndex[idx];
                if (!snap) {
                  const { manualApproval, ...rest } = line;
                  return rest;
                }
                const { _action, _index, _materialIndex, _source, _before, manualApproval, ...patchedFields } = snap;
                const merged = { ...line, ...patchedFields };
                delete merged.manualApproval;
                editedItemsToSync.push(merged);
                return merged;
              }
              return line;
            })
            .filter((line: any) => line !== null);

          const updatedTableData = {
            ...tableData,
            step11_items: updatedStep11,
            ...(materialLines.length > 0 ? { materialLines: updatedMaterialLines } : {}),
            // Product-level Configuration (Unit Type, Base Required Qty, Dim
            // A-C, wastage default) approved alongside the item changes —
            // merge it into THIS card's own live configBasis snapshot too,
            // not just the master template (step11_products /
            // product_step3_config, handled further below). Without this,
            // the product's on-screen calculation here would keep using its
            // old dimensions/base qty even after the change was approved —
            // only the next fresh "+ Add Product" elsewhere would pick it up.
            ...(pendingProductConfig ? {
              configBasis: {
                ...(tableData.configBasis || {}),
                requiredUnitType: pendingProductConfig.requiredUnitType || tableData.configBasis?.requiredUnitType || "Sqft",
                baseRequiredQty: pendingProductConfig.baseRequiredQty ?? tableData.configBasis?.baseRequiredQty ?? 1,
                wastagePctDefault: pendingProductConfig.wastagePctDefault ?? tableData.configBasis?.wastagePctDefault ?? 0,
                dimA: pendingProductConfig.dimA ?? tableData.configBasis?.dimA,
                dimB: pendingProductConfig.dimB ?? tableData.configBasis?.dimB,
                dimC: pendingProductConfig.dimC ?? tableData.configBasis?.dimC,
              },
            } : {}),
          };
          await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(updatedTableData), computeItemValue(updatedTableData), request.boq_item_id]);
          // Sync to Sketch if linked (non-blocking): approved qty/description changes land here.
          bomSketchSync.syncBoqItemToSketch(request.boq_item_id, updatedTableData).catch(err => console.error("Sync to sketch failed:", err));

          // Sync additions, edits, and deletions into the global product
          // library so Manage Product (and the next "+ Add Product" for this
          // product) reflect them. This has to touch every table that stores
          // a copy of the product's material list, mirroring exactly what
          // "Manage Product -> Edit -> Save" itself writes to:
          //   - step11_product_items   (the "Approved" config Manage Product shows)
          //   - product_step3_config_items (the "draft"/working config — this is
          //     also what Generate BOM's "+ Add Product" reads materialLines from,
          //     see confirmAddToBom's GET /api/product-step3-config/:id call, so
          //     skipping this table means a deleted material silently reappears
          //     the next time this product is added to a BOM)
          //   - product_approval_items (audit-trail row, if an 'approved' one exists)
          if (tableData.product_id && (newItemsToInsert.length > 0 || editedItemsToSync.length > 0 || deletedItemsToSync.length > 0 || pendingProductConfig)) {
            const activeConfigRes = await query(
              `SELECT id, config_name FROM step11_products WHERE product_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [tableData.product_id]
            );
            const configNameForSync: string | null = activeConfigRes.rowCount && activeConfigRes.rowCount > 0
              ? activeConfigRes.rows[0].config_name
              : null;

            // Latest draft/working config for this product (Step 3 table).
            const step3ConfigRes = configNameForSync
              ? await query(
                `SELECT id FROM product_step3_config WHERE product_id = $1 AND config_name = $2 ORDER BY updated_at DESC LIMIT 1`,
                [tableData.product_id, configNameForSync]
              )
              : await query(
                `SELECT id FROM product_step3_config WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1`,
                [tableData.product_id]
              );
            const step3ConfigId: number | null = step3ConfigRes.rowCount && step3ConfigRes.rowCount > 0
              ? step3ConfigRes.rows[0].id
              : null;

            // Persist product-level Configuration edits (Unit Type,
            // Description, Dim A-C, Base Required Qty) submitted alongside
            // this request — both onto the live "Approved" config
            // (step11_products) and the draft/working config
            // (product_step3_config), mirroring what "Manage Product ->
            // Edit -> Save" itself writes to those same columns.
            if (pendingProductConfig) {
              const pc = pendingProductConfig;
              if (activeConfigRes.rowCount && activeConfigRes.rowCount > 0) {
                await query(
                  `UPDATE step11_products SET
                     required_unit_type = $1, base_required_qty = $2, wastage_pct_default = $3,
                     dim_a = $4, dim_b = $5, dim_c = $6, description = $7, updated_at = NOW()
                   WHERE id = $8`,
                  [
                    pc.requiredUnitType || "Sqft",
                    pc.baseRequiredQty ?? 1,
                    pc.wastagePctDefault ?? 0,
                    pc.dimA ?? null,
                    pc.dimB ?? null,
                    pc.dimC ?? null,
                    pc.description ?? null,
                    activeConfigRes.rows[0].id,
                  ]
                );
              }
              if (step3ConfigId) {
                await query(
                  `UPDATE product_step3_config SET
                     required_unit_type = $1, base_required_qty = $2, wastage_pct_default = $3,
                     dim_a = $4, dim_b = $5, dim_c = $6, description = $7, updated_at = NOW()
                   WHERE id = $8`,
                  [
                    pc.requiredUnitType || "Sqft",
                    pc.baseRequiredQty ?? 1,
                    pc.wastagePctDefault ?? 0,
                    pc.dimA ?? null,
                    pc.dimB ?? null,
                    pc.dimC ?? null,
                    pc.description ?? null,
                    step3ConfigId,
                  ]
                );
              }
            }

            // Matching audit-trail "approved" row, if one exists.
            const approvalRowRes = configNameForSync
              ? await query(
                `SELECT id FROM product_approvals WHERE product_id = $1 AND config_name = $2 AND status = 'approved'`,
                [tableData.product_id, configNameForSync]
              )
              : { rowCount: 0, rows: [] as any[] };
            const approvalRowId: number | string | null = approvalRowRes.rowCount && approvalRowRes.rowCount > 0
              ? approvalRowRes.rows[0].id
              : null;

            if (activeConfigRes.rowCount && activeConfigRes.rowCount > 0) {
              const step11ProductId = activeConfigRes.rows[0].id;

              for (const item of newItemsToInsert) {
                const matId = item.id || item.material_id || item.materialId || "00000000-0000-0000-0000-000000000000";
                const matName = item.name || item.title || item.material_name || "";

                const existingRes = await query(
                  `SELECT id FROM step11_product_items WHERE step11_product_id = $1 AND (material_id::text = $2::text OR material_name = $3)`,
                  [step11ProductId, matId, matName]
                );

                if (existingRes.rowCount && existingRes.rowCount > 0) {
                  // Legacy item that frontend treated as "add" because it had no manualApproval.
                  // It already exists in the global library, so just update it.
                  await query(
                    `UPDATE step11_product_items SET
                       unit = $1, qty = $2, supply_rate = $3, install_rate = $4,
                       rate = $5, amount = $6, freeze_and_edit = $7,
                       apply_wastage = $8, shop_name = $9, base_qty = $10,
                       wastage_pct = $11, location = $12, description = $13
                     WHERE step11_product_id = $14 
                     AND (
                       material_id::text = $15::text 
                       OR material_name = $16
                     )`,
                    [
                      item.unit || "nos",
                      item.qty || 0,
                      item.supplyRate ?? item.supply_rate ?? 0,
                      item.installRate ?? item.install_rate ?? 0,
                      (item.supplyRate ?? item.supply_rate ?? 0) + (item.installRate ?? item.install_rate ?? 0),
                      (item.qty || 0) * ((item.supplyRate ?? item.supply_rate ?? 0) + (item.installRate ?? item.install_rate ?? 0)),
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.location || "",
                      item.description ?? null,
                      step11ProductId,
                      matId,
                      matName
                    ]
                  );
                } else {
                  await query(
                    `INSERT INTO step11_product_items 
                           (step11_product_id, material_id, material_name, unit, qty, supply_rate, install_rate, rate, amount, location, freeze_and_edit, apply_wastage, shop_name, base_qty, wastage_pct, description)
                           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
                    [
                      step11ProductId,
                      matId,
                      matName,
                      item.unit || "nos",
                      item.qty || 0,
                      item.supplyRate ?? item.supply_rate ?? 0,
                      item.installRate ?? item.install_rate ?? 0,
                      (item.supplyRate ?? item.supply_rate ?? 0) + (item.installRate ?? item.install_rate ?? 0),
                      (item.qty || 0) * ((item.supplyRate ?? item.supply_rate ?? 0) + (item.installRate ?? item.install_rate ?? 0)),
                      item.location || "",
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.description ?? null
                    ]
                  );
                }
              }

              // Best-effort match on material_id (falling back to name) —
              // step11_items entries don't carry a direct FK to their
              // step11_product_items row, so this mirrors how "add" already
              // links the two tables loosely.
              for (const item of editedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId;
                const supplyRate = item.supplyRate ?? item.supply_rate ?? 0;
                const installRate = item.installRate ?? item.install_rate ?? 0;
                await query(
                  `UPDATE step11_product_items SET
                     qty = $1, supply_rate = $2, install_rate = $3, rate = $4, amount = $5,
                     freeze_and_edit = $6, apply_wastage = $7, base_qty = $8, wastage_pct = $9,
                     description = $10
                   WHERE step11_product_id = $11 AND (
                     ($12::text IS NOT NULL AND material_id::text = $12::text) OR material_name = $13
                   )`,
                  [
                    item.qty || 0,
                    supplyRate,
                    installRate,
                    supplyRate + installRate,
                    (item.qty || 0) * (supplyRate + installRate),
                    item.freezeAndEdit === true || item.freeze_and_edit === true,
                    item.applyWastage !== undefined ? item.applyWastage : true,
                    item.baseQty ?? item.qty ?? 0,
                    item.wastagePct !== undefined ? item.wastagePct : null,
                    item.description ?? null,
                    step11ProductId,
                    materialId || null,
                    item.name || item.title || item.material_name,
                  ]
                );
              }

              for (const item of deletedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId;
                await query(
                  `DELETE FROM step11_product_items
                   WHERE step11_product_id = $1 AND (
                     ($2::text IS NOT NULL AND material_id::text = $2::text) OR material_name = $3
                   )`,
                  [step11ProductId, materialId || null, item.name || item.title || item.material_name]
                );
              }

              // Update total cost of the config
              await query(
                `UPDATE step11_products 
                       SET total_cost = (
                           SELECT COALESCE(SUM(qty * (COALESCE(supply_rate, 0) + COALESCE(install_rate, 0))), 0) 
                           FROM step11_product_items 
                           WHERE step11_product_id = $1
                       )
                       WHERE id = $1`,
                [step11ProductId]
              );
            }

            // Mirror the exact same add / edit / delete into the Step 3
            // draft/working config — this is what confirmAddToBom actually
            // reads materialLines from (GET /api/product-step3-config/:id),
            // so without this a deleted material would reappear the next
            // time the product is added to a BOM even though it's gone
            // from the "Approved" config above.
            if (step3ConfigId) {
              for (const item of newItemsToInsert) {
                const matId = item.id || item.material_id || item.materialId || null;
                const matName = item.name || item.title || item.material_name || "";
                const supplyRate = item.supplyRate ?? item.supply_rate ?? 0;
                const installRate = item.installRate ?? item.install_rate ?? 0;

                const existingRes = await query(
                  `SELECT id FROM product_step3_config_items WHERE step3_config_id = $1 AND (
                     ($2::text IS NOT NULL AND material_id::text = $2::text) OR material_name = $3
                   )`,
                  [step3ConfigId, matId, matName]
                );

                if (existingRes.rowCount && existingRes.rowCount > 0) {
                  await query(
                    `UPDATE product_step3_config_items SET
                       unit = $1, qty = $2, supply_rate = $3, install_rate = $4, rate = $5,
                       amount = $6, freeze_and_edit = $7, apply_wastage = $8, shop_name = $9,
                       base_qty = $10, wastage_pct = $11, location = $12, description = $13
                     WHERE step3_config_id = $14 AND (
                       ($15::text IS NOT NULL AND material_id::text = $15::text) OR material_name = $16
                     )`,
                    [
                      item.unit || "nos", item.qty || 0, supplyRate, installRate,
                      supplyRate + installRate, (item.qty || 0) * (supplyRate + installRate),
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.location || "",
                      item.description ?? null,
                      step3ConfigId, matId, matName,
                    ]
                  );
                } else {
                  await query(
                    `INSERT INTO product_step3_config_items
                       (step3_config_id, material_id, material_name, unit, qty, supply_rate, install_rate, rate, amount, location, freeze_and_edit, apply_wastage, shop_name, base_qty, wastage_pct, description)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                    [
                      step3ConfigId, matId, matName, item.unit || "nos", item.qty || 0,
                      supplyRate, installRate, supplyRate + installRate,
                      (item.qty || 0) * (supplyRate + installRate), item.location || "",
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.description ?? null,
                    ]
                  );
                }
              }

              for (const item of editedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId || null;
                const supplyRate = item.supplyRate ?? item.supply_rate ?? 0;
                const installRate = item.installRate ?? item.install_rate ?? 0;
                await query(
                  `UPDATE product_step3_config_items SET
                     qty = $1, supply_rate = $2, install_rate = $3, rate = $4, amount = $5,
                     freeze_and_edit = $6, apply_wastage = $7, base_qty = $8, wastage_pct = $9,
                     description = $10
                   WHERE step3_config_id = $11 AND (
                     ($12::text IS NOT NULL AND material_id::text = $12::text) OR material_name = $13
                   )`,
                  [
                    item.qty || 0, supplyRate, installRate, supplyRate + installRate,
                    (item.qty || 0) * (supplyRate + installRate),
                    item.freezeAndEdit === true || item.freeze_and_edit === true,
                    item.applyWastage !== undefined ? item.applyWastage : true,
                    item.baseQty ?? item.qty ?? 0,
                    item.wastagePct !== undefined ? item.wastagePct : null,
                    item.description ?? null,
                    step3ConfigId, materialId, item.name || item.title || item.material_name,
                  ]
                );
              }

              for (const item of deletedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId || null;
                await query(
                  `DELETE FROM product_step3_config_items
                   WHERE step3_config_id = $1 AND (
                     ($2::text IS NOT NULL AND material_id::text = $2::text) OR material_name = $3
                   )`,
                  [step3ConfigId, materialId, item.name || item.title || item.material_name]
                );
              }

              await query(
                `UPDATE product_step3_config
                   SET total_cost = (
                     SELECT COALESCE(SUM(qty * (COALESCE(supply_rate, 0) + COALESCE(install_rate, 0))), 0)
                     FROM product_step3_config_items WHERE step3_config_id = $1
                   ), updated_at = NOW()
                 WHERE id = $1`,
                [step3ConfigId]
              );
            }

            // Keep the audit-trail "approved" record's own item list in sync too,
            // exactly like save-approved-edit does, so its history stays accurate.
            if (approvalRowId) {
              for (const item of newItemsToInsert) {
                const matId = item.id || item.material_id || item.materialId || null;
                const matName = item.name || item.title || item.material_name || "";
                const supplyRate = item.supplyRate ?? item.supply_rate ?? 0;
                const installRate = item.installRate ?? item.install_rate ?? 0;

                const existingRes = await query(
                  `SELECT id FROM product_approval_items WHERE approval_id = $1 AND (
                     ($2::text IS NOT NULL AND material_id::text = $2::text) OR material_name = $3
                   )`,
                  [approvalRowId, matId, matName]
                );

                if (existingRes.rowCount && existingRes.rowCount > 0) {
                  await query(
                    `UPDATE product_approval_items SET
                       unit = $1, qty = $2, supply_rate = $3, install_rate = $4, rate = $5,
                       amount = $6, freeze_and_edit = $7, apply_wastage = $8, shop_name = $9,
                       base_qty = $10, wastage_pct = $11, location = $12, description = $13
                     WHERE approval_id = $14 AND (
                       ($15::text IS NOT NULL AND material_id::text = $15::text) OR material_name = $16
                     )`,
                    [
                      item.unit || "nos", item.qty || 0, supplyRate, installRate,
                      supplyRate + installRate, (item.qty || 0) * (supplyRate + installRate),
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.location || "",
                      item.description ?? null,
                      approvalRowId, matId, matName,
                    ]
                  );
                } else {
                  await query(
                    `INSERT INTO product_approval_items
                       (approval_id, material_id, material_name, unit, qty, supply_rate, install_rate, rate, amount, location, freeze_and_edit, apply_wastage, shop_name, base_qty, wastage_pct, description)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                    [
                      approvalRowId, matId, matName, item.unit || "nos", item.qty || 0,
                      supplyRate, installRate, supplyRate + installRate,
                      (item.qty || 0) * (supplyRate + installRate), item.location || "",
                      item.freezeAndEdit === true || item.freeze_and_edit === true,
                      item.applyWastage !== undefined ? item.applyWastage : true,
                      item.shopName || item.shop_name || null,
                      item.baseQty ?? item.qty ?? 0,
                      item.wastagePct !== undefined ? item.wastagePct : null,
                      item.description ?? null,
                    ]
                  );
                }
              }

              for (const item of editedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId || null;
                const supplyRate = item.supplyRate ?? item.supply_rate ?? 0;
                const installRate = item.installRate ?? item.install_rate ?? 0;
                await query(
                  `UPDATE product_approval_items SET
                     qty = $1, supply_rate = $2, install_rate = $3, rate = $4, amount = $5,
                     freeze_and_edit = $6, apply_wastage = $7, base_qty = $8, wastage_pct = $9,
                     description = $10
                   WHERE approval_id = $11 AND (
                     ($12::text IS NOT NULL AND material_id::text = $12::text) OR material_name = $13
                   )`,
                  [
                    item.qty || 0, supplyRate, installRate, supplyRate + installRate,
                    (item.qty || 0) * (supplyRate + installRate),
                    item.freezeAndEdit === true || item.freeze_and_edit === true,
                    item.applyWastage !== undefined ? item.applyWastage : true,
                    item.baseQty ?? item.qty ?? 0,
                    item.wastagePct !== undefined ? item.wastagePct : null,
                    item.description ?? null,
                    approvalRowId, materialId, item.name || item.title || item.material_name,
                  ]
                );
              }

              for (const item of deletedItemsToSync) {
                const materialId = item.id || item.material_id || item.materialId || null;
                await query(
                  `DELETE FROM product_approval_items
                   WHERE approval_id = $1 AND (
                     ($2::text IS NOT NULL AND material_id::text = $2::text) OR material_name = $3
                   )`,
                  [approvalRowId, materialId, item.name || item.title || item.material_name]
                );
              }

              await query(
                `UPDATE product_approvals
                   SET total_cost = (
                     SELECT COALESCE(SUM(qty * (COALESCE(supply_rate, 0) + COALESCE(install_rate, 0))), 0)
                     FROM product_approval_items WHERE approval_id = $1
                   ), updated_at = NOW()
                 WHERE id = $1`,
                [approvalRowId]
              );
            }
          }

        } else {
          // save_as: create a brand new Product Card from the approved
          // snapshot, using the same insert shape as the existing manual
          // "+ Add Item" / "+ Add Product" flow. Source card is only
          // unlocked, never modified otherwise.
          const snapshotItems: any[] = Array.isArray(request.items) ? request.items : JSON.parse(request.items || "[]");
          const calcResults = request.calculated_results ? (typeof request.calculated_results === "string" ? JSON.parse(request.calculated_results) : request.calculated_results) : {};
          const productConfig = calcResults.productConfig || {};

          const newItems = snapshotItems.map((it: any, i: number) => {
            const { manualApproval, manual, is_pending, ...rest } = it || {};
            return { ...rest, s_no: i + 1 };
          });

          // Build configBasis for a modern product definition (if dimensions were provided in Save As)
          const configBasis = productConfig.requiredUnitType ? {
            requiredUnitType: productConfig.requiredUnitType,
            baseRequiredQty: Number(productConfig.baseRequiredQty) || 1,
            wastagePctDefault: 0,
            dimA: productConfig.dimA !== undefined ? Number(productConfig.dimA) : undefined,
            dimB: productConfig.dimB !== undefined ? Number(productConfig.dimB) : undefined,
            dimC: productConfig.dimC !== undefined ? Number(productConfig.dimC) : undefined,
          } : undefined;

          // Convert items to materialLines for modern product definition
          const materialLines = configBasis ? newItems.map((it: any) => ({
            id: it.materialId || it.id,
            name: it.name || it.title,
            unit: it.unit,
            location: it.location || "Main Area",
            baseQty: Number(it.qty ?? it.baseQty ?? 0),
            wastagePct: it.wastagePct,
            supplyRate: Number(it.supplyRate ?? it.supply_rate ?? 0),
            installRate: Number(it.installRate ?? it.install_rate ?? 0),
            shop_name: it.shop_name,
            shop_id: it.shop_id,
            applyWastage: it.applyWastage !== false,
            applyRounding: true,
            freezeAndEdit: it.freezeAndEdit,
            description: it.description || it.title || it.name
          })) : undefined;

          const newItemId = `item-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
          const maxSortOrderResult = await query(`SELECT MAX(sort_order) as max_sort_order FROM boq_items WHERE version_id = $1`, [boqRow.version_id]);
          const nextSortOrder = (maxSortOrderResult.rows[0]?.max_sort_order || 0) + 1;

          const newTableData = {
            product_name: request.new_product_name,
            category: productConfig.category || tableData.category || "General",
            category_name: productConfig.category || tableData.category_name || tableData.category || "General",
            subcategory: productConfig.subcategory || null,
            description: productConfig.description || null,
            step11_items: newItems,
            configBasis,
            materialLines,
            // Target defaults to the Base Required Qty entered in the Save As
            // wizard (matches the preview computeBoq(..., baseRequiredQty)
            // shown before approval — see ManualItemSaveDialogs.tsx). Previously
            // this was hardcoded to 1, which silently scaled every material
            // quantity down by a factor of baseRequiredQty the moment the
            // product was approved (perUnitQty = baseQty / baseRequiredQty,
            // scaledQty = perUnitQty * targetRequiredQty). The "Project Target"
            // field on the item card remains fully editable afterward for
            // projects that need a different quantity than the base recipe.
            targetRequiredQty: configBasis?.baseRequiredQty || 1,
            finalize_description: productConfig.description || newItems[0]?.description || request.new_product_name,
            save_as_source_boq_item_id: request.boq_item_id,
            save_as_request_id: id,
          };

          // 1. Get or Create global product in Product Library, using the
          // category/subcategory chosen in the Save As wizard (falls back to
          // the source product's category if none was picked for some reason).
          const chosenCategory = productConfig.category || tableData.category || null;
          const chosenSubcategory = productConfig.subcategory || null;
          let globalProductId: string;
          const existingProductRes = await query(
            `SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
            [request.new_product_name]
          );

          if (existingProductRes.rowCount && existingProductRes.rowCount > 0) {
            globalProductId = existingProductRes.rows[0].id;
            // Keep the product's category/subcategory in sync with what was
            // chosen for this Save As request (only overwrites when provided).
            await query(
              `UPDATE products SET category = COALESCE($1, category), subcategory = COALESCE($2, subcategory) WHERE id = $3`,
              [chosenCategory, chosenSubcategory, globalProductId]
            );
            // If this product was previously trashed/archived, restore it
            // so it shows up in Manage Product again.
            await query(
              `DELETE FROM archive_records WHERE module = 'products' AND origin_id = $1`,
              [globalProductId]
            );
          } else {
            const productResult = await query(
              `INSERT INTO products (name, category, subcategory, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
              [request.new_product_name, chosenCategory, chosenSubcategory, approvedByName]
            );
            globalProductId = productResult.rows[0].id;
          }

          // 2. Calculate total_cost and create the product configuration.
          // Prefer calcResults.grandTotal — the EXACT total the user saw in
          // the wizard preview (computeBoq output, wastage + rounding
          // applied). Falls back to summing each item's own already-computed
          // `amount` (also wastage-adjusted) if grandTotal is ever missing;
          // previously this summed raw baseQty * rate, which ignored wastage
          // entirely and could under-report total_cost vs. what was approved.
          const itemsToInsert = materialLines || newItems;
          let totalCost = Number(calcResults.grandTotal);
          if (!totalCost && totalCost !== 0) {
            totalCost = newItems.reduce((sum: number, it: any) => sum + Number(it.amount || 0), 0);
          }

          const step11ProductResult = await query(
            `INSERT INTO step11_products (product_id, product_name, config_name, category_id, subcategory_id, total_cost, required_unit_type, base_required_qty, wastage_pct_default, dim_a, dim_b, dim_c, description, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
             RETURNING id`,
            [
              globalProductId,
              request.new_product_name,
              `Save As Config - ${id.substring(0, 8)}`,
              chosenCategory,
              chosenSubcategory,
              totalCost,
              configBasis?.requiredUnitType || 'Sqft',
              configBasis?.baseRequiredQty || 1,
              Number(productConfig.wastagePctDefault) || 0,
              configBasis?.dimA || null,
              configBasis?.dimB || null,
              configBasis?.dimC || null,
              productConfig.description || null,
            ]
          );
          const step11ProductId = step11ProductResult.rows[0].id;

          // 3. Create the product items. Pull qty/amount from `newItems`
          // (parallel array to itemsToInsert/materialLines) — the wizard
          // already computed these with wastage + rounding applied via the
          // SAME computeBoq() engine Manage Product's own Save button uses
          // (see ManualItemSaveDialogs.tsx: roundOff = line.roundOffQty,
          // amount = line.lineTotal). materialLines only carries the raw
          // pre-wastage baseQty, so reading qty/amount from it (as an
          // earlier version of this fix did) would under-report both here,
          // inconsistent with how a normal Manage Product save stores them.
          for (let i = 0; i < itemsToInsert.length; i++) {
            const item = itemsToInsert[i];
            const srcItem = newItems[i] || item;
            const sRate = item.supplyRate ?? item.supply_rate ?? 0;
            const iRate = item.installRate ?? item.install_rate ?? 0;
            const qtyVal = Number(srcItem.roundOff ?? srcItem.requiredQty ?? srcItem.qty ?? item.baseQty ?? 0);
            const amountVal = srcItem.amount !== undefined && srcItem.amount !== null ? Number(srcItem.amount) : qtyVal * (sRate + iRate);
            await query(
              `INSERT INTO step11_product_items 
               (step11_product_id, material_id, material_name, unit, qty, supply_rate, install_rate, rate, amount, location, freeze_and_edit, apply_wastage, shop_name, base_qty, wastage_pct)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
              [
                step11ProductId,
                item.id || item.material_id || item.materialId,
                item.name || item.title || item.material_name,
                item.unit,
                qtyVal,
                sRate,
                iRate,
                sRate + iRate,
                amountVal,
                item.location || 'Main Area',
                item.freezeAndEdit === true,
                item.applyWastage !== false,
                item.shop_name || item.shopName || null,
                item.baseQty ?? qtyVal,
                item.wastagePct !== undefined ? item.wastagePct : null
              ]
            );
          }

          // 3b. Also create the matching Step 3 "draft/working" config
          // (product_step3_config / product_step3_config_items) — this is
          // the ONLY table confirmAddToBom's GET /api/product-step3-config/:id
          // reads from. Without a row here, that call 404s and "+ Add
          // Product" silently falls back to a default config (baseRequiredQty
          // = 1, material lines rebuilt from the picker instead of the real
          // approved recipe) — i.e. this product could never be correctly
          // re-added to a project. Mirrors what "Manage Product -> Edit ->
          // Save" itself writes to these same tables.
          const step3ConfigResultNew = await query(
            `INSERT INTO product_step3_config (
              product_id, product_name, config_name, category_id, subcategory_id,
              total_cost, required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, description, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
             RETURNING id`,
            [
              globalProductId,
              request.new_product_name,
              `Save As Config - ${id.substring(0, 8)}`,
              chosenCategory,
              chosenSubcategory,
              totalCost,
              configBasis?.requiredUnitType || 'Sqft',
              configBasis?.baseRequiredQty || 1,
              Number(productConfig.wastagePctDefault) || 0,
              configBasis?.dimA || null,
              configBasis?.dimB || null,
              configBasis?.dimC || null,
              productConfig.description || null,
            ]
          );
          const step3ConfigIdNew = step3ConfigResultNew.rows[0].id;
          for (let i = 0; i < itemsToInsert.length; i++) {
            const item = itemsToInsert[i];
            const srcItem = newItems[i] || item;
            const sRate = item.supplyRate ?? item.supply_rate ?? 0;
            const iRate = item.installRate ?? item.install_rate ?? 0;
            const qtyVal = Number(srcItem.roundOff ?? srcItem.requiredQty ?? srcItem.qty ?? item.baseQty ?? 0);
            const amountVal = srcItem.amount !== undefined && srcItem.amount !== null ? Number(srcItem.amount) : qtyVal * (sRate + iRate);
            await query(
              `INSERT INTO product_step3_config_items
               (step3_config_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, description)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
              [
                step3ConfigIdNew,
                item.id || item.material_id || item.materialId,
                item.name || item.title || item.material_name,
                item.unit,
                qtyVal,
                sRate + iRate,
                sRate,
                iRate,
                item.location || 'Main Area',
                amountVal,
                item.baseQty ?? qtyVal,
                item.wastagePct !== undefined ? item.wastagePct : null,
                item.applyWastage !== false,
                item.freezeAndEdit === true,
                item.shop_name || item.shopName || null,
                item.description || item.title || item.name || null,
              ]
            );
          }

          // 4. Create an 'approved' record in product_approvals so the product
          //    shows under "Approved" in Manage Product (not "Needs Work")
          const configNameForApproval = `Save As Config - ${id.substring(0, 8)}`;
          await query(
            `INSERT INTO product_approvals (
              product_id, product_name, config_name, category_id, subcategory_id, total_cost,
              required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, status, created_by, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'approved',$13,NOW(),NOW())`,
            [
              globalProductId,
              request.new_product_name,
              configNameForApproval,
              chosenCategory,
              chosenSubcategory,
              totalCost,
              configBasis?.requiredUnitType || 'Sqft',
              configBasis?.baseRequiredQty || 1,
              0,
              configBasis?.dimA || null,
              configBasis?.dimB || null,
              configBasis?.dimC || null,
              approvedByName
            ]
          );

          // 5. Update the newTableData to link to the global product
          (newTableData as any).product_id = globalProductId;

          // 6. Insert into current BOM (fix varchar 50 error on estimator)
          const estimatorId = `save_as_${id.substring(0, 8)}`;
          await query(
            `INSERT INTO boq_items (id, project_id, estimator, table_data, version_id, user_added, sort_order, computed_value, created_at)
             VALUES ($1, $2, $3, $4, $5, true, $6, $7, NOW())`,
            [newItemId, boqRow.project_id, estimatorId, JSON.stringify(newTableData), boqRow.version_id || null, nextSortOrder, computeItemValue(newTableData)]
          );
          createdBoqItemId = newItemId;

          if (boqRes.rowCount && boqRes.rowCount > 0) {
            const updatedStep11 = step11Items.filter((it: any, idx: number) => {
              // Remove items at the submitted indexes — they have been moved
              // into the new product card created above.
              if (itemIndexes.includes(idx)) {
                return false; // Remove this item
              }
              return true; // Keep this item
            });
            if (updatedStep11.length === 0) {
              // Delete the empty source card from the BOM
              await query(`DELETE FROM boq_items WHERE id = $1`, [request.boq_item_id]);
            } else {
              const updatedTableData = { ...tableData, step11_items: updatedStep11 };
              await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(updatedTableData), computeItemValue(updatedTableData), request.boq_item_id]);
            }
          }

          if (boqRow.version_id) {
            await query(
              `INSERT INTO boq_history (version_id, user_id, user_full_name, action, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6)`,
              [boqRow.version_id, approvedBy, approvedByName, "ADDED", newItemId, request.new_product_name]
            );
          }
        }

        await query(
          `UPDATE boq_manual_item_requests SET status = 'approved', approved_by = $1, approved_by_name = $2, decided_at = NOW(), updated_at = NOW(), created_boq_item_id = $3 WHERE id = $4`,
          [approvedBy, approvedByName, createdBoqItemId, id]
        );

        try {
          await recalculateProjectValue(boqRow.project_id, boqRow.version_id || undefined);
        } catch (recalcErr) {
          console.warn("boq-manual-item-requests approve — recalculateProjectValue failed (non-fatal):", recalcErr);
        }

        res.json({ message: "Approved", createdBoqItemId });
      } catch (err) {
        console.error("POST /api/boq-manual-item-requests/:id/approve error:", err);
        res.status(500).json({ message: "Failed to approve request", error: (err as any)?.message });
      }
    }
  );

  // POST /api/boq-manual-item-requests/:id/reject
  app.post(
    "/api/boq-manual-item-requests/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body || {};
        const reqRes = await query(`SELECT * FROM boq_manual_item_requests WHERE id = $1 AND status = 'pending'`, [id]);
        if (reqRes.rowCount === 0) {
          res.status(404).json({ message: "Pending request not found" });
          return;
        }
        const request = reqRes.rows[0];
        const itemIndexes: number[] = Array.isArray(request.item_indexes) ? request.item_indexes : JSON.parse(request.item_indexes || "[]");
        const userObj = (req.user as any) || {};
        const rejectedBy = userObj.id || "system";
        const rejectedByName = userObj.fullName || userObj.username || "System";

        const boqRes = await query(`SELECT id, project_id, version_id, table_data FROM boq_items WHERE id = $1`, [request.boq_item_id]);
        if (boqRes.rowCount && boqRes.rowCount > 0) {
          const boqRow = boqRes.rows[0];
          const tableData = typeof boqRow.table_data === "string" ? JSON.parse(boqRow.table_data) : (boqRow.table_data || {});
          const step11Items: any[] = Array.isArray(tableData.step11_items) ? tableData.step11_items : [];
          const materialLines: any[] = Array.isArray(tableData.materialLines) ? tableData.materialLines : [];

          let updatedStep11: any[];
          if (request.type === "save") {
            // Only truly-new "add" items never belonged to the approved
            // product — remove those on reject. Items that were only
            // proposed for editing or deletion were already live on the
            // product, so they must simply be unlocked, unchanged.
            updatedStep11 = step11Items
              .map((it: any, idx: number) => {
                if (!itemIndexes.includes(idx)) return it;
                if (!it.manualApproval || it.manualApproval.requestId !== id) return it;
                const action = it.manualApproval.action || "add";
                if (action === "add") return null;
                const { manualApproval, ...rest } = it;
                return rest;
              })
              .filter((it: any) => it !== null);
          } else {
            // save_as rejected: original product is untouched, just unlock.
            updatedStep11 = step11Items.map((it: any, idx: number) => {
              if (!itemIndexes.includes(idx)) return it;
              if (!it.manualApproval || it.manualApproval.requestId !== id) return it;
              const { manualApproval, ...rest } = it;
              return rest;
            });
          }
          // Un-flag any materialLine deletions this request proposed — they
          // were never removed anywhere, so rejecting just clears the
          // pending marker and the material reappears as before.
          const updatedMaterialLines = materialLines.map((line: any) => {
            if (!line?.manualApproval || line.manualApproval.requestId !== id) return line;
            const { manualApproval, ...rest } = line;
            return rest;
          });
          const updatedTableData = {
            ...tableData,
            step11_items: updatedStep11,
            ...(materialLines.length > 0 ? { materialLines: updatedMaterialLines } : {}),
          };
          await query(`UPDATE boq_items SET table_data = $1, computed_value = $2 WHERE id = $3`, [JSON.stringify(updatedTableData), computeItemValue(updatedTableData), request.boq_item_id]);
          try {
            await recalculateProjectValue(boqRow.project_id, boqRow.version_id || undefined);
          } catch (recalcErr) {
            console.warn("boq-manual-item-requests reject — recalculateProjectValue failed (non-fatal):", recalcErr);
          }
        }

        await query(
          `UPDATE boq_manual_item_requests SET status = 'rejected', rejection_reason = $1, approved_by = $2, approved_by_name = $3, decided_at = NOW(), updated_at = NOW() WHERE id = $4`,
          [reason || null, rejectedBy, rejectedByName, id]
        );

        res.json({ message: "Rejected" });
      } catch (err) {
        console.error("POST /api/boq-manual-item-requests/:id/reject error:", err);
        res.status(500).json({ message: "Failed to reject request", error: (err as any)?.message });
      }
    }
  );

  // POST /api/boq-items/reorder - Persist new sort order for BOM items
  app.post(
    "/api/boq-items/reorder",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team", "pre_sales", "finance_team"),
    async (req: Request, res: Response) => {
      try {
        const { itemIds } = req.body; // Expects array of item IDs in correct order
        if (!Array.isArray(itemIds)) {
          return res.status(400).json({ message: "itemIds array is required" });
        }

        console.log("Reordering items:", itemIds.length);

        // Update each item with its new sort order (index in the array)
        // Using a transaction for efficiency and safety
        await query("BEGIN");
        for (let i = 0; i < itemIds.length; i++) {
          await query(
            "UPDATE boq_items SET sort_order = $1 WHERE id = $2",
            [i, itemIds[i]]
          );
        }
        await query("COMMIT");

        res.json({ message: "Sort order updated successfully" });
      } catch (err: any) {
        await query("ROLLBACK");
        console.error("POST /api/boq-items/reorder error", err);
        res.status(500).json({ message: "Failed to update sort order" });
      }
    },
  );

  // GET /api/boq-items - Fetch BOQ items for a project (legacy, all versions)
  app.get(
    "/api/boq-items",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { project_id } = req.query;

        if (!project_id) {
          res
            .status(400)
            .json({ message: "project_id query parameter is required" });
          return;
        }

        const result = await query(
          `SELECT id, project_id, version_id, estimator, table_data, created_at FROM boq_items 
         WHERE project_id = $1 AND user_added = true ORDER BY created_at ASC`,
          [project_id],
        );

        const items = result.rows.map((row: any) => ({
          id: row.id,
          project_id: row.project_id,
          version_id: row.version_id,
          estimator: row.estimator,
          table_data:
            typeof row.table_data === "string"
              ? JSON.parse(row.table_data)
              : row.table_data,
          created_at: row.created_at,
        }));

        res.json({ items });
      } catch (err) {
        console.error("GET /api/boq-items error", err);
        res.status(500).json({ message: "Failed to fetch BOQ items" });
      }
    },
  );

  // PUT /api/boq-items/:itemId - Update a BOQ item's table_data
  app.put(
    "/api/boq-items/:itemId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { itemId } = req.params;
        const { table_data } = req.body;

        if (!table_data) {
          res.status(400).json({ message: "table_data is required" });
          return;
        }

        await query(
          `UPDATE boq_items SET table_data = $1, computed_value = $2, created_at = NOW() WHERE id = $3`,
          [JSON.stringify(table_data), computeItemValue(table_data), itemId],
        );

        // Recalculate project value
        const itemRes = await query(`SELECT project_id, version_id FROM boq_items WHERE id = $1`, [itemId]);
        if (itemRes.rows.length > 0) {
          await recalculateProjectValue(itemRes.rows[0].project_id, itemRes.rows[0].version_id);
        }

        // Sync to Sketch if linked (non-blocking)
        bomSketchSync.syncBoqItemToSketch(itemId, table_data).catch(err => console.error("Sync to sketch failed:", err));

        res.json({ message: "BOQ item updated successfully" });
      } catch (err) {
        console.error("PUT /api/boq-items/:itemId error", err);
        res.status(500).json({ message: "Failed to update BOQ item" });
      }
    },
  );

  // DELETE /api/boq-items/:itemId - Delete a BOQ item
  app.delete(
    "/api/boq-items/:itemId",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { itemId } = req.params;

        // Get item data before archiving
        const itemRes = await query(`SELECT * FROM boq_items WHERE id = $1`, [itemId]);
        if (itemRes.rows.length === 0) {
          return res.status(404).json({ message: "BOQ item not found" });
        }

        const itemData = itemRes.rows[0];
        const projectId = itemData.project_id;

        // Isolation guard, checked BEFORE the sketch cascade / archive below so a
        // refused delete has no side effects. This is what stops a stale page
        // (e.g. still holding v1's item ids while v2 is on screen) from deleting
        // an item out of a locked/approved version.
        if (itemData.version_id) {
          const itemVerState = await getVersionState(itemData.version_id);
          if (isVersionFrozen(itemVerState)) {
            return res.status(409).json({
              message: "This item belongs to a locked or approved version and cannot be deleted. Request an edit first.",
              code: "VERSION_LOCKED",
            });
          }
        }

        // Split View live sync: if this BOQ item was generated from a sketch plan item,
        // remove that source sketch item too so the Sketch pane stays in sync.
        // A cloned version (v2) inherits sketch_item_id from v1 in table_data, so
        // only cascade when THIS item's version is the one actively linked to a
        // sketch plan — otherwise deleting in v2 would delete v1's sketch item.
        try {
          // Resolves the sketch row from table_data or the mapping table, and only deletes it
          // if it belongs to the plan this version is linked to.
          await bomSketchSync.deleteLinkedSketchItem(itemId, itemData.version_id || null, itemData.table_data);
        } catch (cascadeErr) {
          console.error("[DELETE /api/boq-items/:itemId] Failed to cascade-delete linked sketch item", cascadeErr);
        }

        // Archive instead of hard delete
        const archived = await archiveService.archiveItem('boq_items', itemId, itemData);
        if (req.query.action === 'trash' && archived) {
          await archiveService.trashArchiveItem(archived.id);
        }

        // Recalculate project value
        if (projectId) {
          await recalculateProjectValue(projectId, itemData.version_id);
        }

        // Track deletion in history if it was a copied item
        if (itemData.copied_from_item_id && itemData.version_id) {
          const userObj = (req.user as any) || {};
          const userId = userObj.id || 'system';
          const userFull = userObj.fullName || userObj.username || 'System';

          let td = itemData.table_data || {};
          if (typeof td === 'string') {
            try { td = JSON.parse(td); } catch { td = {}; }
          }
          const itemName = td.product_name || td.item || td.name || td.category_name || "Unknown Item";

          await query(
            `INSERT INTO boq_history (version_id, user_id, user_full_name, action, reason, item_id, item_name) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [itemData.version_id, userId, userFull, 'DELETED', req.query.reason || 'No justification provided', itemId, itemName]
          );
        }

        res.json({ message: "BOQ item archived" });
      } catch (err) {
        console.error("DELETE /api/boq-items/:itemId error", err);
        res.status(500).json({ message: "Failed to delete BOQ item" });
      }
    },
  );

  // ====== BOQ TEMPLATE ROUTES ======

  // GET /api/boq-templates - List all templates
  app.get("/api/boq-templates", authMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await query("SELECT * FROM boq_templates ORDER BY name ASC");
      const archivedIds = await archiveService.getArchivedItemIds('boq_templates');
      const trashedIds = await archiveService.getTrashedItemIds('boq_templates');
      const filtered = result.rows.filter((r) => !(new Set(archivedIds)).has(r.id) && !(new Set(trashedIds)).has(r.id));
      res.json({ templates: filtered });
    } catch (err) {
      console.error("GET /api/boq-templates error", err);
      res.status(500).json({ message: "Failed to fetch templates" });
    }
  });

  // POST /api/boq-templates - Save a new template
  app.post("/api/boq-templates", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { name, config } = req.body;
      if (!name || !config) {
        return res.status(400).json({ message: "Name and config are required" });
      }

      const upsertResult = await query(
        `INSERT INTO boq_templates (name, config, updated_at) 
         VALUES ($1, $2, NOW()) 
         ON CONFLICT (name) DO UPDATE SET config = $2, updated_at = NOW()
         RETURNING id`,
        [name, JSON.stringify(config)]
      );

      // Ensure it's not hidden if it was previously deleted/archived
      if (upsertResult.rows[0]) {
        await archiveService.restoreByOriginId('boq_templates', upsertResult.rows[0].id);
      }

      res.json({ message: "Template saved successfully" });
    } catch (err) {
      console.error("POST /api/boq-templates error", err);
      res.status(500).json({ message: "Failed to save template" });
    }
  });

  // DELETE /api/boq-templates/:id - Delete a template
  app.delete("/api/boq-templates/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const getTpl = await query("SELECT * FROM boq_templates WHERE id = $1", [id]);
      if (getTpl.rows.length === 0) return res.status(404).json({ message: "Template not found" });

      const archived = await archiveService.archiveItem('boq_templates', id, getTpl.rows[0]);
      if (req.query.action === 'trash' && archived) {
        await archiveService.trashArchiveItem(archived.id);
      }
      res.json({ message: "Template archived" });
    } catch (err) {
      console.error("DELETE /api/boq-templates error", err);
      res.status(500).json({ message: "Failed to delete template" });
    }
  });

  // ======================================================================
  // ✅ BOM TEMPLATES ROUTES (Generate BOM Page)
  // ======================================================================

  // GET /api/bom-templates - List all BOM templates
  app.get("/api/bom-templates", authMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await query("SELECT * FROM bom_templates ORDER BY name ASC");
      const archivedIds = await archiveService.getArchivedItemIds('bom_templates');
      const trashedIds = await archiveService.getTrashedItemIds('bom_templates');
      const filtered = result.rows.filter((r) => !(new Set(archivedIds)).has(r.id) && !(new Set(trashedIds)).has(r.id));
      res.json({ templates: filtered });
    } catch (err) {
      console.error("GET /api/bom-templates error", err);
      res.status(500).json({ message: "Failed to fetch BOM templates" });
    }
  });

  // POST /api/bom-templates - Save a new BOM template
  app.post("/api/bom-templates", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { name, config } = req.body;
      if (!name || !config) {
        return res.status(400).json({ message: "Name and config are required" });
      }

      const upsertResult = await query(
        `INSERT INTO bom_templates (name, config, updated_at) 
         VALUES ($1, $2, NOW()) 
         ON CONFLICT (name) DO UPDATE SET config = $2, updated_at = NOW()
         RETURNING id`,
        [name, JSON.stringify(config)]
      );

      // Ensure it's not hidden if it was previously deleted/archived
      if (upsertResult.rows[0]) {
        await archiveService.restoreByOriginId('bom_templates', upsertResult.rows[0].id);
      }

      res.json({ message: "BOM Template saved successfully" });
    } catch (err) {
      console.error("POST /api/bom-templates error", err);
      res.status(500).json({ message: "Failed to save BOM template" });
    }
  });

  // DELETE /api/bom-templates/:id - Delete a BOM template
  app.delete("/api/bom-templates/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const getTpl = await query("SELECT * FROM bom_templates WHERE id = $1", [id]);
      if (getTpl.rows.length === 0) return res.status(404).json({ message: "Template not found" });

      const archived = await archiveService.archiveItem('bom_templates', id, getTpl.rows[0]);
      if (req.query.action === 'trash' && archived) {
        await archiveService.trashArchiveItem(archived.id);
      }
      res.json({ message: "BOM Template archived" });
    } catch (err) {
      console.error("DELETE /api/bom-templates error", err);
      res.status(500).json({ message: "Failed to delete BOM template" });
    }
  });

  // Legacy estimator step 9 / 11 / 12 table endpoints (tables removed)
  app.post("/api/estimator-step9-items", authMiddleware, async (_req: Request, res: Response) => {
    res.status(410).json({ message: "estimator_step9_cart table has been removed" });
  });
  app.get("/api/estimator-step9-items", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ items: [] });
  });
  app.delete("/api/estimator-step9-items", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ message: "Removed" });
  });
  app.post("/api/estimator-step11-groups", authMiddleware, async (_req: Request, res: Response) => {
    res.status(410).json({ message: "estimator_step11_finalize_boq table has been removed" });
  });
  app.get("/api/estimator-step11-groups", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ items: [] });
  });
  app.delete("/api/estimator-step11-groups", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ message: "Removed" });
  });
  app.get("/api/step11-by-product", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ items: [] });
  });
  app.post("/api/estimator-step12-qa-selection", authMiddleware, async (_req: Request, res: Response) => {
    res.status(410).json({ message: "estimator_step12_qa_boq table has been removed" });
  });
  app.get("/api/estimator-step12-qa-selection", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ items: [] });
  });
  app.delete("/api/estimator-step12-qa-selection", authMiddleware, async (_req: Request, res: Response) => {
    res.json({ message: "Removed" });
  });

  // ====== STEP 11 PRODUCT CONFIGURATION ROUTES ======

  // POST /api/step11-products - Save product configuration
  app.post(
    "/api/step11-products",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      console.log("[POST /api/step11-products] body:", JSON.stringify(req.body).slice(0, 200) + "...");
      try {
        const {
          productId,
          productName,
          configName,
          categoryId,
          subcategoryId,
          totalCost,
          items,
        } = req.body;

        if (!productId) {
          console.warn("[POST /api/step11-products] Missing productId");
          res.status(400).json({ message: "Product ID is required" });
          return;
        }

        // Start transaction
        await query("BEGIN");

        try {
          // 1. Optional: Delete existing configuration if we specifically want to overwrite by config_name?
          // For now, let's just allow multiple. If config_name is provided, we could overwrite it.

          if (configName) {
            console.log(`[POST /api/step11-products] Checking for existing config named "${configName}" for productId: ${productId}`);
            await query("DELETE FROM step11_products WHERE product_id = $1 AND config_name = $2", [
              productId,
              configName,
            ]);
          }

          // ensure columns exist

          // Expand text column limits to prevent saving errors on long names/descriptions

          // 2. Insert into step11_products
          console.log(`[POST /api/step11-products] Inserting new product config for productId: ${productId}`);
          const productResult = await query(
            `INSERT INTO step11_products (product_id, product_name, config_name, category_id, subcategory_id, total_cost, required_unit_type, base_required_qty, wastage_pct_default, dim_a, dim_b, dim_c, description, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
             RETURNING id`,
            [
              productId,
              productName,
              configName || 'Default Configuration',
              categoryId,
              subcategoryId,
              totalCost,
              req.body.requiredUnitType || 'Sqft',
              req.body.baseRequiredQty || 1,
              req.body.wastagePctDefault || 0,
              req.body.dimA || null,
              req.body.dimB || null,
              req.body.dimC || null,
              req.body.description || null
            ],
          );

          const step11ProductId = productResult.rows[0].id;
          console.log(`[POST /api/step11-products] Inserted step11_products with internal ID: ${step11ProductId}`);

          // 3. Insert items
          if (items && Array.isArray(items)) {
            console.log(`[POST /api/step11-products] Inserting ${items.length} items`);
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              console.log(`[POST /api/step11-products] Inserting item ${i + 1}/${items.length}:`, JSON.stringify(item));
              // ensure column exists

              // Expand text column limits

              await query(
                `INSERT INTO step11_product_items 
                 (step11_product_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, freeze_and_edit, apply_wastage, shop_name, base_qty)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                [
                  step11ProductId,
                  item.materialId,
                  item.materialName,
                  item.unit,
                  item.qty,
                  item.rate,
                  item.supplyRate,
                  item.installRate,
                  item.location,
                  item.amount,
                  item.freezeAndEdit === true || item.freeze_and_edit === true,
                  item.applyWastage !== undefined ? item.applyWastage : true,
                  item.shopName || item.shop_name || null,
                  item.baseQty ?? item.qty
                ],
              );
            }
          }

          console.log("[POST /api/step11-products] All items inserted. Committing...");
          await query("COMMIT");
          console.log("[POST /api/step11-products] Transaction committed. Sending 201 response.");
          res.status(201).json({ message: "Configuration saved successfully" });
        } catch (err) {
          console.error("[POST /api/step11-products] Internal error during transaction:", err);
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/step11-products error:", err instanceof Error ? err.message : err);
        console.error("Full error:", err);
        res.status(500).json({ message: "Failed to save product configuration", error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  // POST /api/product-step3-config - Save Step 3 (configuration step) data separately
  app.post(
    "/api/product-step3-config",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const {
          productId,
          productName,
          configName,
          categoryId,
          subcategoryId,
          totalCost,
          items,
          requiredUnitType,
          baseRequiredQty,
          wastagePctDefault,
          dimA,
          dimB,
          dimC,
          description
        } = req.body;

        if (!productId) {
          res.status(400).json({ message: "Product ID is required" });
          return;
        }

        await query("BEGIN");
        try {
          // Delete existing Step 3 config for this product (overwrite)
          await query("DELETE FROM product_step3_config WHERE product_id = $1", [productId]);

          // ensure columns exist


          // Insert new Step 3 config header
          const configResult = await query(
            `INSERT INTO product_step3_config (
              product_id, product_name, config_name, category_id, subcategory_id, 
              total_cost, required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, description,
              created_at, updated_at
            )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW()) RETURNING id`,
            [
              productId,
              productName,
              configName || "Default",
              categoryId,
              subcategoryId,
              totalCost,
              requiredUnitType || 'Sqft',
              baseRequiredQty || 1,
              wastagePctDefault || 0,
              dimA || null,
              dimB || null,
              dimC || null,
              description || null
            ],
          );

          const step3ConfigId = configResult.rows[0].id;

          // insert items
          if (items && Array.isArray(items)) {
            // ensure column exists

            // Add shop_name to config items


            for (const item of items) {
              await query(
                `INSERT INTO product_step3_config_items
                 (step3_config_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
                [
                  step3ConfigId,
                  item.materialId,
                  item.materialName,
                  item.unit,
                  item.qty,
                  item.rate,
                  item.supplyRate,
                  item.installRate,
                  item.location,
                  item.amount,
                  item.baseQty,
                  item.wastagePct,
                  item.applyWastage !== undefined ? item.applyWastage : true,
                  item.freezeAndEdit === true || item.freeze_and_edit === true,
                  item.shopName || item.shop_name || null,
                  item.isProjectPricing === true || item.is_project_pricing === true
                ],
              );
            }
          }

          await query("COMMIT");
          res.status(201).json({ message: "Step 3 configuration saved successfully", id: step3ConfigId });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-step3-config error:", err instanceof Error ? err.message : err);
        res.status(500).json({ message: "Failed to save Step 3 configuration", error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  // GET /api/product-step3-config/:productId - Load Step 3 config for a product
  app.get(
    "/api/product-step3-config/:productId",
    authMiddleware,
    async (req: Request, res: Response) => {
      const { productId } = req.params;
      try {
        const isValidUUID = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        const isUUID = isValidUUID(productId);

        let configQuery = "";
        let configParams: any[] = [];
        if (isUUID) {
          configQuery = "SELECT * FROM product_step3_config WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1";
          configParams = [productId];
        } else {
          // If productId is not a UUID, query by product_name instead
          configQuery = "SELECT * FROM product_step3_config WHERE product_name = $1 ORDER BY updated_at DESC LIMIT 1";
          configParams = [productId];
        }

        const configResult = await query(configQuery, configParams);
        if (configResult.rows.length === 0) {
          res.status(404).json({ message: "No Step 3 configuration found" });
          return;
        }
        const config = configResult.rows[0];
        const itemsResult = await query(
          "SELECT * FROM product_step3_config_items WHERE step3_config_id = $1 ORDER BY id ASC",
          [config.id],
        );
        res.json({ config, items: itemsResult.rows });
      } catch (err) {
        console.error("GET /api/product-step3-config/:productId error:", err);
        res.status(500).json({ message: "Failed to load Step 3 configuration" });
      }
    },
  );

  // GET /api/step11-products/:productId - Load ALL configurations for this product
  app.get(
    "/api/step11-products/:productId",
    async (req: Request, res: Response) => {
      const { productId } = req.params;

      try {
        // Helper function to check if a string is a valid UUID
        const isValidUUID = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        const isUUID = isValidUUID(productId);

        // 0. Fetch the product name for this productId to ensure we catch all configurations
        // (Legacy data might use different UUIDs for the same product name)
        let productName = null;
        if (isUUID) {
          const productInfo = await query("SELECT name FROM products WHERE id = $1", [productId]);
          productName = productInfo.rows[0]?.name;
        }

        // 1. Fetch approved configurations (Step 11)
        // Query by BOTH productId and productName to ensure consistency, but ONLY if productId is a valid UUID
        let step11Query = "";
        let step11Params: any[] = [];
        if (isUUID) {
          step11Query = `SELECT s.*, pr.name as live_product_name, 
           COALESCE(pr.name, s.product_name) as product_name, 
           'approved' as status FROM step11_products s
           LEFT JOIN products pr ON s.product_id = pr.id
           WHERE s.product_id = $1 ${productName ? "OR s.product_name = $2" : ""} 
           ORDER BY s.updated_at DESC`;
          step11Params = productName ? [productId, productName] : [productId];
        } else {
          // If productId is not a UUID (it's a legacy name), just search by name
          const searchName = productName || productId;
          step11Query = `SELECT s.*, pr.name as live_product_name, 
           COALESCE(pr.name, s.product_name) as product_name, 
           'approved' as status FROM step11_products s
           LEFT JOIN products pr ON s.product_id = pr.id
           WHERE s.product_name = $1
           ORDER BY s.updated_at DESC`;
          step11Params = [searchName];
        }
        const step11Result = await query(step11Query, step11Params);

        // 2. Fetch draft configurations (Step 3)
        let step3Query = "";
        let step3Params: any[] = [];
        if (isUUID) {
          step3Query = `SELECT s.*, pr.name as live_product_name, 
           COALESCE(pr.name, s.product_name) as product_name, 
           'draft' as status FROM product_step3_config s
           LEFT JOIN products pr ON s.product_id = pr.id::varchar
           WHERE s.product_id = $1 ${productName ? "OR s.product_name = $2" : ""} 
           ORDER BY s.updated_at DESC`;
          step3Params = productName ? [productId, productName] : [productId];
        } else {
          const searchName = productName || productId;
          step3Query = `SELECT s.*, pr.name as live_product_name, 
           COALESCE(pr.name, s.product_name) as product_name, 
           'draft' as status FROM product_step3_config s
           LEFT JOIN products pr ON s.product_id = pr.id::varchar
           WHERE s.product_name = $1
           ORDER BY s.updated_at DESC`;
          step3Params = [searchName];
        }
        const step3Result = await query(step3Query, step3Params);


        // Fetch latest Step 3 config for this product to use as smart fallback for legacy records
        let step3LatestQuery = "";
        let step3LatestParams: any[] = [];
        if (isUUID) {
          step3LatestQuery = `SELECT required_unit_type, base_required_qty, wastage_pct_default, description FROM product_step3_config 
           WHERE product_id = $1 ${productName ? "OR product_name = $2" : ""} 
           ORDER BY updated_at DESC LIMIT 1`;
          step3LatestParams = productName ? [productId, productName] : [productId];
        } else {
          const searchName = productName || productId;
          step3LatestQuery = `SELECT required_unit_type, base_required_qty, wastage_pct_default, description FROM product_step3_config 
           WHERE product_name = $1
           ORDER BY updated_at DESC LIMIT 1`;
          step3LatestParams = [searchName];
        }
        const step3LatestResult = await query(step3LatestQuery, step3LatestParams);
        const step3Fallback = step3LatestResult.rows[0] || { required_unit_type: 'Sqft', base_required_qty: 100, wastage_pct_default: 0, description: null };

        // 3 & 4. Load ALL items for ALL configs in two queries (was one query per config).
        const step11Ids = step11Result.rows.map((p: any) => p.id);
        const step3Ids = step3Result.rows.map((p: any) => p.id);
        const [step11ItemsRes, step3ItemsRes] = await Promise.all([
          step11Ids.length
            ? query("SELECT * FROM step11_product_items WHERE step11_product_id = ANY($1)", [step11Ids])
            : Promise.resolve({ rows: [] as any[] }),
          step3Ids.length
            ? query("SELECT * FROM product_step3_config_items WHERE step3_config_id = ANY($1)", [step3Ids])
            : Promise.resolve({ rows: [] as any[] }),
        ]);
        const groupBy = (rows: any[], key: string) => {
          const m = new Map<string, any[]>();
          for (const r of rows) {
            const k = String(r[key]);
            const arr = m.get(k);
            if (arr) arr.push(r); else m.set(k, [r]);
          }
          return m;
        };
        const step11Items = groupBy(step11ItemsRes.rows, "step11_product_id");
        const step3Items = groupBy(step3ItemsRes.rows, "step3_config_id");

        const enhancedStep11 = step11Result.rows.map((p: any) => {
          p.required_unit_type = p.required_unit_type || step3Fallback.required_unit_type || 'Sqft';
          p.base_required_qty = p.base_required_qty || step3Fallback.base_required_qty || 100;
          p.wastage_pct_default = p.wastage_pct_default || step3Fallback.wastage_pct_default || 0;
          p.description = p.description || step3Fallback.description;
          return { product: p, items: step11Items.get(String(p.id)) || [] };
        });
        const enhancedStep3 = step3Result.rows.map((p: any) => ({
          product: p,
          items: step3Items.get(String(p.id)) || [],
        }));

        // 5. Merge, Sort, and Deduplicate by config_name
        const mergedConfigs = [...enhancedStep11, ...enhancedStep3].sort((a, b) =>
          new Date(b.product.updated_at).getTime() - new Date(a.product.updated_at).getTime()
        );

        const seenNames = new Set<string>();
        const allConfigs = mergedConfigs.filter(cfg => {
          // Deduplicate within the same status, but allow different statuses with same name
          // This ensures an Approved config isn't hidden by a newer Draft of the same name.
          const configKey = `${(cfg.product.config_name || "").toLowerCase().trim()}|${cfg.product.status}`;
          if (seenNames.has(configKey)) {
            return false;
          }
          seenNames.add(configKey);
          return true;
        });

        res.json({
          configurations: allConfigs,
        });
      } catch (err) {
        console.error("GET /api/step11-products/:productId error", err);
        res.status(500).json({ message: "Failed to load product configurations" });
      }
    },
  );

  // GET /api/step11-products/config/:id - Load specific configuration with items
  app.get(
    "/api/step11-products/config/:id",
    async (req: Request, res: Response) => {
      const { id } = req.params;
      console.log("[GET /api/step11-products/config/:id] id:", id);
      try {
        const productResult = await query(
          `SELECT s.*, pr.name as live_product_name, 
           COALESCE(pr.name, s.product_name) as product_name
           FROM step11_products s
           LEFT JOIN products pr ON s.product_id = pr.id
           WHERE s.id = $1`,
          [id],
        );

        if (productResult.rows.length === 0) {
          res.status(404).json({ message: "Configuration not found" });
          return;
        }

        const product = productResult.rows[0];
        // Fetch Step 3 fallback for legacy records
        const step3Result = await query(
          "SELECT required_unit_type, base_required_qty, wastage_pct_default, description FROM product_step3_config WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1",
          [product.product_id]
        );
        const step3Fallback = step3Result.rows[0] || { required_unit_type: 'Sqft', base_required_qty: 100, wastage_pct_default: 0, description: null };

        // Apply fallbacks for legacy records
        product.required_unit_type = product.required_unit_type || step3Fallback.required_unit_type || 'Sqft';
        product.base_required_qty = product.base_required_qty || step3Fallback.base_required_qty || 100;
        product.wastage_pct_default = product.wastage_pct_default || step3Fallback.wastage_pct_default || 0;
        product.description = product.description || step3Fallback.description;

        const itemsResult = await query(
          "SELECT * FROM step11_product_items WHERE step11_product_id = $1",
          [id],
        );

        res.json({
          product,
          items: itemsResult.rows,
        });
      } catch (err) {
        console.error("GET /api/step11-products/config/:id error", err);
        res.status(500).json({ message: "Failed to load specific configuration" });
      }
    },
  );

  // DELETE /api/step11-products/config/:id - Delete a configuration
  app.delete(
    "/api/step11-products/config/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

      try {
        await query("BEGIN");
        let result;
        if (isUuid) {
          // Permanent Step 11 configuration
          result = await query("DELETE FROM step11_products WHERE id = $1", [id]);
        } else {
          // Step 3 Draft configuration (ID is integer)
          result = await query("DELETE FROM product_step3_config WHERE id = $1", [id]);
        }
        await query("COMMIT");

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Configuration not found" });
          return;
        }
        res.json({ message: "Configuration deleted successfully" });
      } catch (err) {
        await query("ROLLBACK");
        console.error("DELETE /api/step11-products/config/:id error", err);
        res.status(500).json({ message: "Failed to delete configuration" });
      }
    }
  );

  // PUT /api/step11-products/config/:id - Update configuration name (rename)
  app.put(
    "/api/step11-products/config/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const { config_name } = req.body || {};
      if (!config_name || typeof config_name !== "string") {
        res.status(400).json({ message: "Invalid config_name" });
        return;
      }

      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      try {
        let result;
        if (isUuid) {
          // Permanent Step 11 configuration
          result = await query("UPDATE step11_products SET config_name = $1, updated_at = NOW() WHERE id = $2", [config_name, id]);
        } else {
          // Step 3 Draft configuration (ID is integer)
          result = await query("UPDATE product_step3_config SET config_name = $1, updated_at = NOW() WHERE id = $2", [config_name, id]);
        }

        if (result.rowCount === 0) {
          res.status(404).json({ message: "Configuration not found" });
          return;
        }

        res.json({ message: "Configuration renamed successfully", config_name });
      } catch (err) {
        console.error("PUT /api/step11-products/config/:id error", err);
        res.status(500).json({ message: "Failed to rename configuration" });
      }
    }
  );

  // ====== GLOBAL SETTINGS ROUTES ======

  app.get("/api/global-settings", authMiddleware, async (_req, res) => {
    try {
      const result = await query(`SELECT * FROM global_settings`);
      const settings: { [key: string]: any } = {};
      result.rows.forEach(row => {
        settings[row.id] = row.value;
      });
      res.json(settings);
    } catch (err) {
      console.error("Failed to fetch global settings:", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  app.put("/api/global-settings/:id", authMiddleware, async (req, res) => {
    try {
      const { id } = req.params;
      const { value } = req.body;
      await query(
        `INSERT INTO global_settings (id, value, updated_at) 
         VALUES ($1, $2, NOW()) 
         ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [id, JSON.stringify(value)]
      );
      res.json({ message: `Setting ${id} updated` });
    } catch (err) {
      console.error(`Failed to update global setting ${req.params.id}:`, err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // ==================== PRODUCT APPROVAL ROUTES ====================
  // Ensure product_approvals has rejection_reason column

  // POST /api/product-approvals - Submit for approval
  app.post(
    "/api/product-approvals",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const {
          productId, productName, configName, categoryId, subcategoryId,
          totalCost, items, requiredUnitType, baseRequiredQty, wastagePctDefault,
          dimA, dimB, dimC, description
        } = req.body;

        if (!productId) {
          res.status(400).json({ message: "Product ID is required" });
          return;
        }

        await query("BEGIN");
        try {
          const approvalResult = await query(
            `INSERT INTO product_approvals (
              product_id, product_name, config_name, category_id, subcategory_id,
              total_cost, required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, description, status, created_by,
              created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',$14,NOW(),NOW()) RETURNING id`,
            [
              productId, productName, configName || "Default", categoryId, subcategoryId,
              totalCost, requiredUnitType || 'Sqft', baseRequiredQty || 1, wastagePctDefault || 0,
              dimA || null, dimB || null, dimC || null, description || null,
              (req.user as any)?.username || 'unknown'
            ]
          );
          const approvalId = approvalResult.rows[0].id;

          if (items && Array.isArray(items)) {
            for (const item of items) {
              await query(
                `INSERT INTO product_approval_items
                 (approval_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                [
                  approvalId, item.materialId, item.materialName, item.unit, item.qty, item.rate,
                  item.supplyRate, item.installRate, item.location, item.amount,
                  item.baseQty, item.wastagePct,
                  item.applyWastage !== undefined ? item.applyWastage : true,
                  item.freezeAndEdit === true || item.freeze_and_edit === true,
                  item.shopName || item.shop_name || null,
                  item.isProjectPricing === true || item.is_project_pricing === true
                ]
              );
            }
          }

          await query("COMMIT");
          res.status(201).json({ message: "Product configuration submitted for approval", id: approvalId });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-approvals error:", err);
        res.status(500).json({ message: "Failed to submit for approval" });
      }
    }
  );

  // GET /api/product-approvals - List all approval requests
  app.get(
    "/api/product-approvals",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const { status, productId } = req.query as { status?: string; productId?: string };
        // Optional filters are applied INSIDE the CTE so Postgres only sorts the rows it needs.
        const where: string[] = [];
        const params: any[] = [];
        if (status === "approved") where.push(`pa.status = 'approved'`);
        if (productId) { params.push(String(productId)); where.push(`pa.product_id::text = $${params.length}`); }
        const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

        // submission_count is computed once with a GROUP BY (was a correlated COUNT(*)
        // subquery executed for every row, which got slower as approvals grew).
        const queryStr = `
          WITH latest AS (
            SELECT DISTINCT ON (pa.product_id, pa.config_name) pa.*
            FROM product_approvals pa
            ${whereSql}
            ORDER BY pa.product_id, pa.config_name, pa.created_at DESC
          ),
          counts AS (
            SELECT product_id, config_name, COUNT(*) AS submission_count
            FROM product_approvals
            ${productId ? "WHERE product_id::text = $1" : ""}
            GROUP BY product_id, config_name
          )
          SELECT DISTINCT ON (p.product_id, p.config_name)
            p.*, pr.name as live_product_name,
            COALESCE(pr.name, p.product_name) as product_name,
            COALESCE(vc.name, f_vc.name, p.category_id) as category_name,
            COALESCE(vsc.name, pr.subcategory, p.subcategory_id) as subcategory_name,
            c.submission_count
          FROM latest p
          LEFT JOIN counts c ON c.product_id = p.product_id AND c.config_name = p.config_name
          LEFT JOIN products pr ON p.product_id = pr.id
          LEFT JOIN vendor_categories vc ON p.category_id = vc.name
          LEFT JOIN material_subcategories vsc ON p.subcategory_id = vsc.name AND (p.category_id = vsc.category OR p.category_id IS NULL)
          LEFT JOIN material_subcategories f_vsc ON pr.subcategory = f_vsc.name
          LEFT JOIN material_categories f_vc ON f_vsc.category = f_vc.name
          ORDER BY p.product_id, p.config_name, p.created_at DESC`;

        const result = await query(queryStr, params);
        res.json({ approvals: result.rows });
      } catch (err) {
        console.error("GET /api/product-approvals error:", err);
        res.status(500).json({ message: "Failed to load approval requests" });
      }
    }
  );

  // GET /api/product-approvals/:id - Get details for a specific approval
  app.get(
    "/api/product-approvals/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const approvalResult = await query(
          `SELECT pa.*, pr.name as live_product_name, 
           COALESCE(pr.name, pa.product_name) as product_name,
           COALESCE(vc.name, f_vc.name, pa.category_id) as category_name,
           COALESCE(vsc.name, pr.subcategory, pa.subcategory_id) as subcategory_name
           FROM product_approvals pa
           LEFT JOIN products pr ON pa.product_id = pr.id
           LEFT JOIN vendor_categories vc ON pa.category_id = vc.name
           LEFT JOIN material_subcategories vsc ON pa.subcategory_id = vsc.name AND (pa.category_id = vsc.category OR pa.category_id IS NULL)
           LEFT JOIN material_subcategories f_vsc ON pr.subcategory = f_vsc.name
           LEFT JOIN material_categories f_vc ON f_vsc.category = f_vc.name
           WHERE pa.id = $1`, [req.params.id]
        );
        if (approvalResult.rows.length === 0) {
          res.status(404).json({ message: "Approval request not found" });
          return;
        }
        const itemsResult = await query(
          "SELECT * FROM product_approval_items WHERE approval_id = $1 ORDER BY id ASC",
          [req.params.id]
        );
        res.json({ approval: approvalResult.rows[0], items: itemsResult.rows });
      } catch (err) {
        console.error("GET /api/product-approvals/:id error:", err);
        res.status(500).json({ message: "Failed to load approval details" });
      }
    }
  );

  // PUT /api/product-approvals/:id - Update details and items
  app.put(
    "/api/product-approvals/:id",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team", "purchase_team", "product_manager", "pre_sales"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const {
          configName, totalCost, items, requiredUnitType, baseRequiredQty,
          wastagePctDefault, dimA, dimB, dimC, description
        } = req.body;

        await query("BEGIN");
        try {
          // Update the approval metadata
          await query(
            `UPDATE product_approvals SET
              config_name = $1, total_cost = $2, required_unit_type = $3,
              base_required_qty = $4, wastage_pct_default = $5,
              dim_a = $6, dim_b = $7, dim_c = $8, description = $9,
              updated_at = NOW()
             WHERE id = $10`,
            [
              configName, totalCost, requiredUnitType, baseRequiredQty,
              wastagePctDefault, dimA || null, dimB || null, dimC || null,
              description || null, id
            ]
          );

          // Delete existing items and re-insert updated ones
          await query("DELETE FROM product_approval_items WHERE approval_id = $1", [id]);

          if (items && Array.isArray(items)) {
            for (const item of items) {
              await query(
                `INSERT INTO product_approval_items
                 (approval_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                [
                  id, item.material_id || item.materialId, item.material_name || item.materialName,
                  item.unit, item.qty, item.rate, item.supply_rate || item.supplyRate,
                  item.install_rate || item.installRate, item.location, item.amount,
                  item.base_qty || item.baseQty, item.wastage_pct || item.wastagePct,
                  item.apply_wastage !== undefined ? item.apply_wastage : (item.applyWastage !== undefined ? item.applyWastage : true),
                  item.freeze_and_edit === true || item.freezeAndEdit === true,
                  item.shop_name || item.shopName || null,
                  item.is_project_pricing === true || item.isProjectPricing === true
                ]
              );
            }
          }

          await query("COMMIT");
          res.json({ message: "Product configuration updated successfully" });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("PUT /api/product-approvals/:id error:", err);
        res.status(500).json({ message: "Failed to update configuration" });
      }
    }
  );

  // POST /api/product-approvals/save-approved-edit
  // Directly updates an ALREADY-APPROVED configuration in place — used by the
  // "Manage Product -> Edit Approved/Submitted Configs" override permission.
  // Unlike the normal Save flow (which creates a new pending approval request that still
  // needs a separate admin approval), this writes straight to the live tables that Generate
  // BOM / Finalize BOQ / PO generation etc. actually read from, so the edit is immediately
  // visible everywhere without a second approval step. Restricted to admin/software_team or
  // anyone explicitly granted the override permission — normal roles keep using the regular
  // request-edit -> admin-approve flow untouched.
  app.post(
    "/api/product-approvals/save-approved-edit",
    authMiddleware,
    requireRoleOrPermission(["admin", "software_team"], "manage_product_edit_locked"),
    async (req: Request, res: Response) => {
      try {
        const {
          productId, productName, configName, categoryId, subcategoryId,
          totalCost, items, requiredUnitType, baseRequiredQty, wastagePctDefault,
          dimA, dimB, dimC, description
        } = req.body;

        if (!productId || !configName) {
          res.status(400).json({ message: "Product ID and configuration name are required" });
          return;
        }

        await query("BEGIN");
        try {
          // 1. Update the live APPROVED configuration (step11_products) in place.
          const existingStep11 = await query(
            "SELECT id FROM step11_products WHERE product_id = $1 AND config_name = $2",
            [productId, configName]
          );
          if (existingStep11.rows.length === 0) {
            await query("ROLLBACK");
            res.status(404).json({ message: "No approved configuration found with this name to update" });
            return;
          }
          const step11Id = existingStep11.rows[0].id;

          await query(
            `UPDATE step11_products SET
              product_name = $1, category_id = $2, subcategory_id = $3, total_cost = $4,
              required_unit_type = $5, base_required_qty = $6, wastage_pct_default = $7,
              dim_a = $8, dim_b = $9, dim_c = $10, description = $11, updated_at = NOW()
             WHERE id = $12`,
            [
              productName, categoryId, subcategoryId, totalCost,
              requiredUnitType || 'Sqft', baseRequiredQty || 1, wastagePctDefault || 0,
              dimA || null, dimB || null, dimC || null, description || null, step11Id
            ]
          );

          await query("DELETE FROM step11_product_items WHERE step11_product_id = $1", [step11Id]);
          if (items && Array.isArray(items)) {
            for (const item of items) {
              await query(
                `INSERT INTO step11_product_items
                 (step11_product_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, freeze_and_edit, apply_wastage, shop_name, base_qty)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                [
                  step11Id, item.materialId, item.materialName, item.unit, item.qty, item.rate,
                  item.supplyRate, item.installRate, item.location, item.amount,
                  item.freezeAndEdit === true || item.freeze_and_edit === true,
                  item.applyWastage !== undefined ? item.applyWastage : true,
                  item.shopName || item.shop_name || null, item.baseQty ?? item.qty
                ]
              );
            }
          }

          // 2. Keep the Step 3 working table in sync too (Manage Product's own loader and
          // Generate BOM's product-add flow both read this table first).
          await query("DELETE FROM product_step3_config WHERE product_id = $1", [productId]);
          const step3Result = await query(
            `INSERT INTO product_step3_config (
              product_id, product_name, config_name, category_id, subcategory_id,
              total_cost, required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, description, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW()) RETURNING id`,
            [
              productId, productName, configName, categoryId, subcategoryId, totalCost,
              requiredUnitType || 'Sqft', baseRequiredQty || 1, wastagePctDefault || 0,
              dimA || null, dimB || null, dimC || null, description || null
            ]
          );
          const step3ConfigId = step3Result.rows[0].id;
          if (items && Array.isArray(items)) {
            for (const item of items) {
              await query(
                `INSERT INTO product_step3_config_items
                 (step3_config_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                [
                  step3ConfigId, item.materialId, item.materialName, item.unit, item.qty, item.rate,
                  item.supplyRate, item.installRate, item.location, item.amount, item.baseQty,
                  item.wastagePct, item.applyWastage !== undefined ? item.applyWastage : true,
                  item.freezeAndEdit === true || item.freeze_and_edit === true,
                  item.shopName || item.shop_name || null,
                  item.isProjectPricing === true || item.is_project_pricing === true
                ]
              );
            }
          }

          // 3. If an audit-trail record exists in product_approvals with status 'approved',
          // keep its items in sync too — without touching its status or creating a new row.
          const existingApproval = await query(
            "SELECT id FROM product_approvals WHERE product_id = $1 AND config_name = $2 AND status = 'approved'",
            [productId, configName]
          );
          if (existingApproval.rows.length > 0) {
            const approvalId = existingApproval.rows[0].id;
            await query(
              `UPDATE product_approvals SET
                total_cost = $1, required_unit_type = $2, base_required_qty = $3,
                wastage_pct_default = $4, dim_a = $5, dim_b = $6, dim_c = $7, description = $8,
                updated_at = NOW()
               WHERE id = $9`,
              [
                totalCost, requiredUnitType, baseRequiredQty, wastagePctDefault,
                dimA || null, dimB || null, dimC || null, description || null, approvalId
              ]
            );
            await query("DELETE FROM product_approval_items WHERE approval_id = $1", [approvalId]);
            if (items && Array.isArray(items)) {
              for (const item of items) {
                await query(
                  `INSERT INTO product_approval_items
                   (approval_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                  [
                    approvalId, item.materialId, item.materialName, item.unit, item.qty, item.rate,
                    item.supplyRate, item.installRate, item.location, item.amount, item.baseQty,
                    item.wastagePct, item.applyWastage !== undefined ? item.applyWastage : true,
                    item.freezeAndEdit === true || item.freeze_and_edit === true,
                    item.shopName || item.shop_name || null,
                    item.isProjectPricing === true || item.is_project_pricing === true
                  ]
                );
              }
            }
          }

          await query("COMMIT");
          res.json({ message: "Approved configuration updated successfully" });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-approvals/save-approved-edit error:", err instanceof Error ? err.message : err);
        res.status(500).json({ message: "Failed to update approved configuration", error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // POST /api/product-approvals/:id/approve - Approve a request
  app.post(
    "/api/product-approvals/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      const { id } = req.params;
      try {
        await query("BEGIN");
        try {
          const approvalResult = await query(
            "SELECT * FROM product_approvals WHERE id = $1 AND status = 'pending'", [id]
          );
          if (approvalResult.rows.length === 0) {
            await query("ROLLBACK");
            res.status(404).json({ message: "Pending approval request not found" });
            return;
          }
          const appVal = approvalResult.rows[0];
          const itemsResult = await query(
            "SELECT * FROM product_approval_items WHERE approval_id = $1", [id]
          );
          const appItems = itemsResult.rows;

          // 1. Save to product_step3_config (overwrite)
          await query("DELETE FROM product_step3_config WHERE product_id = $1", [appVal.product_id]);
          // Ensure columns exist (best-effort)

          const step3ConfigResult = await query(
            `INSERT INTO product_step3_config (
              product_id, product_name, config_name, category_id, subcategory_id,
              total_cost, required_unit_type, base_required_qty, wastage_pct_default,
              dim_a, dim_b, dim_c, description, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW()) RETURNING id`,
            [
              appVal.product_id, appVal.product_name, appVal.config_name,
              appVal.category_id, appVal.subcategory_id, appVal.total_cost,
              appVal.required_unit_type, appVal.base_required_qty, appVal.wastage_pct_default,
              appVal.dim_a, appVal.dim_b, appVal.dim_c, appVal.description
            ]
          );
          const step3Id = step3ConfigResult.rows[0].id;

          // Ensure item columns exist

          for (const item of appItems) {
            await query(
              `INSERT INTO product_step3_config_items
               (step3_config_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, base_qty, wastage_pct, apply_wastage, freeze_and_edit, shop_name, is_project_pricing)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
              [
                step3Id, item.material_id, item.material_name, item.unit,
                item.qty, item.rate, item.supply_rate, item.install_rate,
                item.location, item.amount, item.base_qty, item.wastage_pct,
                item.apply_wastage, item.freeze_and_edit === true || item.freezeAndEdit === true, item.shop_name,
                item.is_project_pricing === true || item.isProjectPricing === true
              ]
            );
          }

          // 2. Save to step11_products (include all columns matching the original POST route)

          // Delete existing config with same config_name if any
          if (appVal.config_name) {
            await query("DELETE FROM step11_products WHERE product_id = $1 AND config_name = $2", [appVal.product_id, appVal.config_name]);
          }

          const step11Result = await query(
            `INSERT INTO step11_products (product_id, product_name, config_name, category_id, subcategory_id, total_cost, required_unit_type, base_required_qty, wastage_pct_default, dim_a, dim_b, dim_c, description, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW()) RETURNING id`,
            [
              appVal.product_id, appVal.product_name, appVal.config_name || 'Default Configuration',
              appVal.category_id, appVal.subcategory_id, appVal.total_cost,
              appVal.required_unit_type || 'Sqft', appVal.base_required_qty || 1, appVal.wastage_pct_default || 0,
              appVal.dim_a, appVal.dim_b, appVal.dim_c, appVal.description
            ]
          );
          const step11Id = step11Result.rows[0].id;


          for (const item of appItems) {
            await query(
              `INSERT INTO step11_product_items (step11_product_id, material_id, material_name, unit, qty, rate, supply_rate, install_rate, location, amount, freeze_and_edit, apply_wastage, shop_name, is_project_pricing)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
              [
                step11Id, item.material_id, item.material_name, item.unit,
                item.qty, item.rate, item.supply_rate, item.install_rate,
                item.location, item.amount,
                item.freeze_and_edit === true || item.freezeAndEdit === true,
                item.apply_wastage, item.shop_name,
                item.is_project_pricing === true || item.isProjectPricing === true
              ]
            );
          }

          // 3. Mark approved
          await query("UPDATE product_approvals SET status = 'approved', updated_at = NOW() WHERE id = $1", [id]);

          await query("COMMIT");
          res.json({ message: "Product configuration approved and saved successfully" });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-approvals/:id/approve error:", err);
        res.status(500).json({ message: "Failed to approve request" });
      }
    }
  );

  // POST /api/product-approvals/:id/reject - Reject a request
  app.post(
    "/api/product-approvals/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { rejection_reason } = req.body;
        const result = await query(
          "UPDATE product_approvals SET status = 'rejected', rejection_reason = $1, updated_at = NOW() WHERE id = $2 AND status = 'pending' RETURNING id",
          [rejection_reason || null, req.params.id]
        );
        if (result.rows.length === 0) {
          res.status(404).json({ message: "Pending approval not found" });
          return;
        }
        res.json({ message: "Product configuration rejected", rejection_reason });
      } catch (err) {
        console.error("POST /api/product-approvals/:id/reject error:", err);
        res.status(500).json({ message: "Failed to reject request" });
      }
    }
  );

  // POST /api/product-approvals/:id/request-edit - Request edit for approved configuration
  app.post(
    "/api/product-approvals/:id/request-edit",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const result = await query(
          "UPDATE product_approvals SET status = 'edit_requested', updated_at = NOW() WHERE id = $1 AND status = 'approved' RETURNING id",
          [id]
        );

        if (result.rows.length === 0) {
          res.status(404).json({ message: "Approved product configuration not found" });
          return;
        }

        res.json({ message: "Edit request submitted successfully" });
      } catch (err) {
        console.error("POST /api/product-approvals/:id/request-edit error:", err);
        res.status(500).json({ message: "Failed to submit edit request" });
      }
    }
  );

  // POST /api/product-approvals/request-edit - Request edit by product_id and config_name (self-healing for legacy configurations)
  app.post(
    "/api/product-approvals/request-edit",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { product_id, config_name } = req.body;
        if (!product_id || !config_name) {
          res.status(400).json({ message: "product_id and config_name are required" });
          return;
        }

        // Try to update existing approved record
        const result = await query(
          "UPDATE product_approvals SET status = 'edit_requested', updated_at = NOW() WHERE product_id = $1 AND config_name = $2 AND status = 'approved' RETURNING id",
          [product_id, config_name]
        );

        if (result.rows.length > 0) {
          res.json({ message: "Edit request submitted successfully" });
          return;
        }

        // If it doesn't exist in product_approvals, check if it exists in step11_products
        const checkStep11 = await query(
          `SELECT id, product_name, category_id, subcategory_id, total_cost, 
                  required_unit_type, base_required_qty, wastage_pct_default, 
                  dim_a, dim_b, dim_c, description 
           FROM step11_products 
           WHERE product_id = $1 AND config_name = $2`,
          [product_id, config_name]
        );

        if (checkStep11.rows.length === 0) {
          res.status(404).json({ message: "Approved product configuration not found" });
          return;
        }

        // Legacy configuration exists. Auto-insert an approval request in edit_requested state!
        const productVal = checkStep11.rows[0];
        const insertId = randomUUID();
        await query(
          `INSERT INTO product_approvals (
            id, product_id, product_name, config_name, status,
            category_id, subcategory_id, total_cost, required_unit_type,
            base_required_qty, wastage_pct_default, dim_a, dim_b, dim_c, description,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, 'edit_requested', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW())`,
          [
            insertId,
            product_id,
            productVal.product_name,
            config_name,
            productVal.category_id || null,
            productVal.subcategory_id || null,
            productVal.total_cost || 0,
            productVal.required_unit_type || null,
            productVal.base_required_qty || null,
            productVal.wastage_pct_default || null,
            productVal.dim_a || null,
            productVal.dim_b || null,
            productVal.dim_c || null,
            productVal.description || null
          ]
        );

        res.json({ message: "Edit request submitted successfully for legacy configuration" });
      } catch (err) {
        console.error("POST /api/product-approvals/request-edit error:", err);
        res.status(500).json({ message: "Failed to submit edit request" });
      }
    }
  );

  // POST /api/product-approvals/:id/approve-edit - Admin approves edit request
  app.post(
    "/api/product-approvals/:id/approve-edit",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      const { id } = req.params;
      try {
        await query("BEGIN");
        try {
          const approvalResult = await query(
            "SELECT * FROM product_approvals WHERE id = $1 AND status = 'edit_requested'", [id]
          );
          if (approvalResult.rows.length === 0) {
            await query("ROLLBACK");
            res.status(404).json({ message: "Edit request not found" });
            return;
          }
          const appVal = approvalResult.rows[0];

          // Delete from step11_products so it is no longer approved
          await query(
            `DELETE FROM step11_product_items 
             WHERE step11_product_id IN (
               SELECT id FROM step11_products 
               WHERE product_id = $1 AND config_name = $2
             )`,
            [appVal.product_id, appVal.config_name]
          );
          await query(
            "DELETE FROM step11_products WHERE product_id = $1 AND config_name = $2",
            [appVal.product_id, appVal.config_name]
          );

          // Change status of the approval request to 'draft' in product_approvals
          await query(
            "UPDATE product_approvals SET status = 'draft', updated_at = NOW() WHERE id = $1",
            [id]
          );

          await query("COMMIT");
          res.json({ message: "Edit request approved. Configuration is now a draft." });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-approvals/:id/approve-edit error:", err);
        res.status(500).json({ message: "Failed to approve edit request" });
      }
    }
  );

  // POST /api/product-approvals/:id/reject-edit - Admin rejects edit request
  app.post(
    "/api/product-approvals/:id/reject-edit",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const result = await query(
          "UPDATE product_approvals SET status = 'approved', updated_at = NOW() WHERE id = $1 AND status = 'edit_requested' RETURNING id",
          [id]
        );
        if (result.rows.length === 0) {
          res.status(404).json({ message: "Edit request not found" });
          return;
        }
        res.json({ message: "Edit request rejected. Configuration remains approved." });
      } catch (err) {
        console.error("POST /api/product-approvals/:id/reject-edit error:", err);
        res.status(500).json({ message: "Failed to reject edit request" });
      }
    }
  );


  // DELETE /api/product-approvals/:id - Delete an approval request and its items
  app.delete(
    "/api/product-approvals/:id",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      const { id } = req.params;
      try {
        await query("BEGIN");
        try {
          // remove child items first
          await query("DELETE FROM product_approval_items WHERE approval_id = $1", [id]);
          const result = await query("DELETE FROM product_approvals WHERE id = $1 RETURNING id", [id]);
          if (result.rows.length === 0) {
            await query("ROLLBACK");
            res.status(404).json({ message: "Approval request not found" });
            return;
          }
          await query("COMMIT");
          res.json({ message: "Approval request deleted" });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("DELETE /api/product-approvals/:id error:", err);
        res.status(500).json({ message: "Failed to delete approval request" });
      }
    }
  );
  // POST /api/product-approvals/bulk-delete - Delete multiple approval requests
  app.post(
    "/api/product-approvals/bulk-delete",
    authMiddleware,
    requireRole("admin", "software_team"),
    async (req: Request, res: Response) => {
      const { ids } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ message: "No IDs provided" });
      }
      try {
        await query("BEGIN");
        try {
          // remove child items first
          await query("DELETE FROM product_approval_items WHERE approval_id = ANY($1)", [ids]);
          await query("DELETE FROM product_approvals WHERE id = ANY($1)", [ids]);
          await query("COMMIT");
          res.json({ message: `${ids.length} approval request(s) deleted` });
        } catch (err) {
          await query("ROLLBACK");
          throw err;
        }
      } catch (err) {
        console.error("POST /api/product-approvals/bulk-delete error:", err);
        res.status(500).json({ message: "Failed to delete approval requests" });
      }
    }
  );

  // ==================== PURCHASE ORDER ROUTES ====================

  // GET /api/purchase-orders/preview-vendors - Find unique vendors for a BOM version
  app.get("/api/purchase-orders/preview-vendors", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { versionId } = req.query;
      if (!versionId) return res.status(400).json({ message: "versionId is required" });

      const itemsResult = await query(
        `SELECT table_data FROM boq_items WHERE version_id = $1 AND user_added = true`,
        [versionId]
      );

      const shopNames = new Set();

      // Helper: extract shop_name from a flat list of items ONLY if qty > 0
      // NOTE: Do NOT recursively drill step11_items for engine products - prevents stale shop leakage
      const extractShopNames = (items: any[]) => {
        for (const item of items) {
          const qty = parseFloat(item.qty || item.quantity || item.requiredQty || item.baseQty || 0) || 0;
          if (qty > 0) {
            const name = item.shop_name || item.shopName;
            if (name && typeof name === "string" && name.trim().length > 0) {
              shopNames.add(name.trim());
            }
          }
        }
      };

      for (const row of itemsResult.rows) {
        const td = parseSafeTableData(row.table_data);

        if (td.materialLines && td.targetRequiredQty !== undefined) {
          // Engine-based product:
          // Shop names come ONLY from materialLines (live config for this version).
          // Only include step11_items that are explicitly marked manual=true.
          // This prevents stale shop names from old approved versions bleeding in.
          if (Array.isArray(td.materialLines)) extractShopNames(td.materialLines);
          if (Array.isArray(td.step11_items)) {
            extractShopNames(td.step11_items.filter((it: any) => it.manual === true));
          }
        } else {
          // Non-engine product: shop names come from step11_items directly
          if (Array.isArray(td.step11_items)) extractShopNames(td.step11_items);
          else if (Array.isArray(td.materialLines)) extractShopNames(td.materialLines);
          else if (Array.isArray(td.rows)) extractShopNames(td.rows);
          else if (Array.isArray(td.items)) extractShopNames(td.items);
        }
      }

      if (shopNames.size === 0) {
        return res.json({ vendors: [] });
      }

      const shopNamesArr = Array.from(shopNames);
      const shopsResult = await query(
        `SELECT id, name, location FROM shops WHERE TRIM(name) = ANY($1::text[])`,
        [shopNamesArr]
      );

      // For shop names with no matching shop record, create placeholder entries
      const foundNames = new Set(shopsResult.rows.map((r) => r.name.trim()));
      const placeholders = shopNamesArr
        .filter(n => !foundNames.has(n))
        .map(n => ({ id: null, name: n, location: null }));

      res.json({ vendors: [...shopsResult.rows, ...placeholders] });
    } catch (err) {
      console.error("GET /api/purchase-orders/preview-vendors error", err);
      res.status(500).json({ message: "Failed to preview vendors" });
    }
  });

  // GET /api/purchase-orders/check-existence?versionId=...
  app.get("/api/purchase-orders/check-existence", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { versionId } = req.query;
      if (!versionId) return res.status(400).json({ message: "Version ID is required" });
      const result = await query("SELECT id FROM purchase_orders WHERE version_id = $1 LIMIT 1", [versionId]);
      res.json({ exists: (result.rowCount ?? 0) > 0 });
    } catch (err) {
      console.error("GET /api/purchase-orders/check-existence error", err);
      res.status(500).json({ message: "Failed to check PO existence" });
    }
  });


  // POST /api/purchase-orders/generate
  app.post(
    "/api/purchase-orders/generate",
    authMiddleware,
    async (req: Request, res: Response) => {
      try {
        const { projectId, versionId, versionNumber, shopFilter } = req.body;
        if (!projectId || !versionId) {
          return res
            .status(400)
            .json({ message: "Project ID and Version ID are required" });
        }
        // shopFilter: optional array of shop names passed from frontend (the correct set for this version)
        const allowedShops: Set<string> | null = Array.isArray(shopFilter) && shopFilter.length > 0
          ? new Set(shopFilter.map((s: string) => s.toLowerCase().trim()))
          : null;

        // 1. Get BOM items for this version
        const itemsResult = await query(
          "SELECT * FROM boq_items WHERE project_id = $1 AND version_id = $2 AND user_added = true",
          [projectId, versionId],
        );

        if (itemsResult.rowCount === 0) {
          return res.status(404).json({ message: "No items found for this BOM version" });
        }

        // Exclude archived/trashed items — must match the same filtering used by
        // GET /api/boq-items/version/:versionId (the BOM screen / Annexure export),
        // otherwise a stray archived/trashed duplicate product still gets pulled in
        // here and inflates PO quantities beyond what the BOM actually shows.
        const archivedBoqItemIds = await archiveService.getArchivedItemIds('boq_items');
        const trashedBoqItemIds = await archiveService.getTrashedItemIds('boq_items');
        itemsResult.rows = itemsResult.rows.filter(
          (row: any) => !archivedBoqItemIds.includes(row.id) && !trashedBoqItemIds.includes(row.id)
        );

        if (itemsResult.rows.length === 0) {
          return res.status(404).json({ message: "No items found for this BOM version" });
        }

        // 2. Extract lines from each item's table_data and group by vendor (shop_id)
        const vendorGroups: Record<string, any[]> = {};

        // Helper: flatten all material lines including those nested inside consolidated products
        const flattenItems = (items: any[]): any[] => {
          const result: any[] = [];
          for (const item of items) {
            // If this item has nested step11_items (consolidated product), drill in
            if (Array.isArray(item.step11_items) && item.step11_items.length > 0) {
              result.push(...flattenItems(item.step11_items));
            } else {
              result.push(item);
            }
          }
          return result;
        }

        for (const boqItem of itemsResult.rows) {
          const tableData = parseSafeTableData(boqItem.table_data);

          let lines: any[] = [];

          if (tableData.materialLines && tableData.targetRequiredQty !== undefined) {
            // Engine-based product: must scale quantities
            const base = Number(tableData.baseRequiredQty || tableData.configBasis?.baseRequiredQty || 1);
            const target = Number(tableData.targetRequiredQty) || 0;

            // 1. Process engine lines (materialLines)
            if (Array.isArray(tableData.materialLines)) {
              const engineLines = tableData.materialLines.map((l: any) => {
                const baseQty = Number(l.baseQty || l.qty || 0);
                const applyR = l.apply_rounding !== undefined ? Boolean(l.apply_rounding) : (l.applyRounding !== undefined ? Boolean(l.applyRounding) : true);

                const applyW = l.applyWastage !== false;
                let defaultW = 0;
                if (tableData.configBasis?.wastagePctDefault !== undefined) {
                  defaultW = Number(tableData.configBasis.wastagePctDefault) / 100;
                }
                const rowWRaw = l.wastagePct !== undefined ? Number(l.wastagePct) : NaN;
                const rowW = !isNaN(rowWRaw) ? rowWRaw / 100 : undefined;
                const wastagePctUsed = applyW ? (rowW !== undefined ? rowW : defaultW) : 0;
                const wastageQty = baseQty * wastagePctUsed;

                const isFrozenQty = (l.freezeAndEdit === true || l.freezeAndEdit === "true" || l.freezeAndEdit === 1 || l.freeze_and_edit === true || l.freeze_and_edit === "true" || l.freeze_and_edit === 1);

                // Include wastage so PO matches BOM exactly
                const effectiveQtyAtBasis = baseQty + wastageQty;
                const roundedQtyAtBasis = applyR ? ceilQty(effectiveQtyAtBasis) : effectiveQtyAtBasis;
                // Always recompute fresh from current base/wastage/rounding so PO qty matches
                // the BOM exactly (including wastage). Do NOT fall back to any stored l.perUnitQty —
                // that field can go stale after edits and silently drop wastage from just that line.
                const perUnitQty = base > 0 ? roundedQtyAtBasis / base : 0;

                const scaledQty = isFrozenQty ? roundedQtyAtBasis : Number((perUnitQty * target).toFixed(2));
                const roundOffQty = isFrozenQty ? roundedQtyAtBasis : (applyR ? ceilQty(scaledQty) : scaledQty);

                const sRate = Number(l.supply_rate || l.supplyRate || 0);
                const iRate = Number(l.install_rate || l.installRate || 0);
                const rate = sRate + iRate;
                const amount = Number((roundOffQty * rate).toFixed(2));

                return {
                  ...l,
                  qty: roundOffQty,
                  rate: rate,
                  amount: Number((roundOffQty * rate).toFixed(2)),
                  item: l.name || l.material_name || "Unknown Item"
                };
              });
              lines.push(...engineLines);
            }

            // 2. Process manual items in engine-based product (if any)
            // Only include items explicitly marked as manual=true (prevents stale copied data)
            if (Array.isArray(tableData.step11_items)) {
              const manualLines = tableData.step11_items.filter((it: any) => it.manual === true).map((it: any) => {
                const qty = Number(it.qty || 0);
                const sRate = Number(it.supply_rate || it.supplyRate || 0);
                const iRate = Number(it.install_rate || it.installRate || 0);
                const rate = sRate + iRate;
                const amount = qty * rate;
                return {
                  ...it,
                  qty,
                  rate,
                  amount: Number((qty * rate).toFixed(2)),
                  item: it.title || it.name || "Unknown Item"
                };
              });
              lines.push(...manualLines);
            }
          } else {
            // Non-engine product: use step11_items, materialLines or rows directly
            if (Array.isArray(tableData.step11_items)) {
              lines = flattenItems(tableData.step11_items);
            } else if (Array.isArray(tableData.materialLines)) {
              lines = flattenItems(tableData.materialLines);
            } else if (Array.isArray(tableData.rows)) {
              lines = flattenItems(tableData.rows);
            } else if (Array.isArray(tableData.items)) {
              lines = flattenItems(tableData.items);
            }

            // For a simple, single-line manual product (e.g. a "Civil Labour charge"
            // typed directly into the BOM), the description the user edits in the BOM
            // UI is the product-level "finalize_description" field — not the line's own
            // description, which is a separate copy set at creation time and can go
            // stale. When there's exactly one line, use finalize_description as the
            // source of truth so the PO shows what's actually on screen. Multi-line
            // products are left untouched since one description can't represent many
            // lines, and this never runs for engine-based products (handled above).
            if (lines.length === 1 && typeof tableData.finalize_description === "string" && tableData.finalize_description.trim() !== "") {
              lines[0] = { ...lines[0], description: tableData.finalize_description };
            }
          }

          for (const line of lines) {
            const qty = parseFloat(line.qty || line.quantity || line.requiredQty || 0);
            if (qty <= 0) continue; // Skip lines with no quantity

            const vendorName = (line.shop_name || line.shopName || "unassigned").trim();
            if (!vendorGroups[vendorName]) {
              vendorGroups[vendorName] = [];
            }
            vendorGroups[vendorName].push({
              ...line,
              boq_item_id: boqItem.id,
              hsn_code: line.hsn_code || tableData.hsn_sac_code || tableData.hsn_code || null,
              sac_code: line.sac_code || tableData.sac_code || null
            });
          }
        }


        // 3. Before creating new POs, remove any existing POs for this specific version
        // This prevents duplicating POs if the user clicks "Confirm & Generate" again.
        const existingPOs = await query(
          "SELECT id, po_number, zoho_purchase_order_id, zoho_sync_status FROM purchase_orders WHERE project_id = $1 AND version_id = $2",
          [projectId, versionId]
        );
        // POs already in Zoho Books are never deleted. Regenerating would have to delete them,
        // so stop here, before anything is removed.
        const syncedExisting = existingPOs.rows.filter(
          (r: any) => r.zoho_purchase_order_id || r.zoho_sync_status === "synced"
        );
        if (syncedExisting.length > 0) {
          return res.status(409).json({
            message: `Cannot regenerate the POs for this version: ${syncedExisting
              .map((r: any) => r.po_number)
              .join(", ")} ${syncedExisting.length > 1 ? "are" : "is"} already synced to Zoho Books and cannot be deleted. Nothing was changed.`,
            zohoSynced: true,
          });
        }

        for (const row of existingPOs.rows) {
          await query("DELETE FROM purchase_order_items WHERE po_id = $1", [row.id]);
          await query("DELETE FROM purchase_orders WHERE id = $1", [row.id]);
        }

        const generatedPos = [];

        // 4. For each vendor group, create a PO
        for (const [vendorName, items] of Object.entries(vendorGroups)) {
          if (vendorName === "unassigned") continue;
          // If shopFilter was provided by frontend, skip shops not in the allowed list
          if (allowedShops && !allowedShops.has(vendorName.toLowerCase().trim())) continue;

          const poNumber = `Anx-${Math.floor(1000 + Math.random() * 9000)}-${Date.now().toString().slice(-4)}`;
          let totalAmount = 0;

          // Look up vendor's UUID by name
          const shopLookup = await query(
            `SELECT id FROM shops WHERE TRIM(name) = $1 LIMIT 1`,
            [vendorName]
          );
          const vendorId = shopLookup.rows.length > 0 ? shopLookup.rows[0].id : vendorName;

          // Create the PO first to get an ID
          const poResult = await query(
            `INSERT INTO purchase_orders (po_number, project_id, vendor_id, vendor_name, status, total, version_id, version_number) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [poNumber, projectId, vendorId, vendorName, "draft", 0, versionId, versionNumber || null],
          );

          const poId = poResult.rows[0].id;

          // Aggregate identical items for this PO
          const aggregatedItems = new Map<string, any>();
          for (const item of items) {
            const itemName = (item.item || item.material_name || item.title || item.name || "Unknown Item").trim();
            const materialId = item.material_id || item.materialId || item.id || null;
            // Group by material ID if available. Manual items (no material ID) have no
            // stable identity of their own, so also fold the description into the key —
            // otherwise two manual items with the same name but different descriptions
            // (e.g. different specs) would silently merge into a single PO line and lose
            // one of the descriptions. Items with a real materialId are unaffected.
            const itemDescription = (item.description || item.location || "").trim().toLowerCase();
            const key = materialId ? String(materialId) : `${itemName.toLowerCase()}::${itemDescription}`;

            if (!aggregatedItems.has(key)) {
              // Store first instance
              const qty = parseFloat(item.qty || item.quantity || 0) || 0;
              // Pending/amended rates default to the original rate on the PO (existing
              // behavior, unchanged). If the user has explicitly checked "use amended
              // rate for PO" on this line, honor that and let the amended rate through.
              const useAmendedRateForPo = item.po_use_amended_rate === true;
              const origRate = (!useAmendedRateForPo && item.original_rate !== undefined && item.original_rate !== null) ? parseFloat(item.original_rate) : null;
              const supplyRate = origRate !== null ? origRate : (parseFloat(item.supply_rate || item.supplyRate || item.rate || 0) || 0);
              const installRate = origRate !== null ? 0 : (parseFloat(item.install_rate || item.installRate || 0) || 0);
              const rate = supplyRate + installRate;

              aggregatedItems.set(key, {
                ...item,
                _agg_qty: qty,
                _agg_rate: rate,
                _agg_name: itemName,
                _agg_mat_id: materialId
              });
            } else {
              // Add to existing
              const existing = aggregatedItems.get(key);
              const qty = parseFloat(item.qty || item.quantity || 0) || 0;
              existing._agg_qty += qty;
            }
          }

          // Insert aggregated items
          for (const item of aggregatedItems.values()) {
            const qty = item._agg_qty;
            const rate = item._agg_rate;
            const amount = Number((qty * rate).toFixed(2));
            totalAmount += amount;

            await query(
              `INSERT INTO purchase_order_items (po_id, material_id, item, description, unit, qty, original_qty, rate, amount, hsn_code, sac_code, qty_modified, gst_percentage) 
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
              [
                poId,
                item._agg_mat_id,
                item._agg_name,
                item.description || item.location || null,
                item.unit || null,
                qty,
                qty, // original_qty starts same as qty
                rate,
                amount,
                item.hsn_code || item.hsn_sac_code || null,
                item.sac_code || null,
                false, // qty_modified starts false
                item.tax_rate ?? item.gst_percentage ?? 18
              ]
            );
          }

          // Update PO with total amount
          await query("UPDATE purchase_orders SET total = $1 WHERE id = $2", [
            totalAmount,
            poId,
          ]);

          generatedPos.push({ id: poId, poNumber, vendorId, totalAmount });
        }

        res.json({
          message: "Purchase orders generated successfully",
          generatedCount: generatedPos.length,
          orders: generatedPos,
        });
      } catch (err) {
        console.error("POST /api/purchase-orders/generate error", err);
        res.status(500).json({ message: "Failed to generate POs" });
      }
    },
  );

  // Helper to parse table data safely
  function parseSafeTableData(raw: any) {
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch { return {}; }
    }
    return raw || {};
  }

  // ====== PO REQUEST ROUTES ======

  // POST /api/po-requests - Raise a new PO Request
  app.post("/api/po-requests", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { projectId, projectName, employeeId, department, items } = req.body;
      const user = (req as any).user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      if (!projectId || !projectName || !items || !items.length) {
        return res.status(400).json({ message: "Missing required fields or items" });
      }

      // Insert PO Request
      const poReqResult = await query(
        `INSERT INTO po_requests 
         (project_id, project_name, requester_id, requester_name, employee_id, department, status) 
         VALUES ($1, $2, $3, $4, $5, $6, 'pending_approval') RETURNING *`,
        [projectId, projectName, user.id, user.fullName || user.username, employeeId || user.employeeCode, department || user.department]
      );

      const poRequest = poReqResult.rows[0];

      // Insert Items
      for (const item of items) {
        await query(
          `INSERT INTO po_request_items 
           (po_request_id, material_id, item, category, subcategory, unit, qty, rate, remarks) 
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [poRequest.id, item.material_id || item.id || null, item.item, item.category, item.subcategory, item.unit, item.qty, item.rate || null, item.remarks]
        );
      }

      res.status(201).json({ message: "PO Request raised successfully", poRequest });
    } catch (err) {
      console.error("POST /api/po-requests error", err);
      res.status(500).json({ message: "Failed to raise PO Request" });
    }
  });

  // GET /api/po-requests - List PO Requests (with optional filters)
  app.get("/api/po-requests", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { status, view } = req.query;
      const user = (req as any).user;

      let queryStr = `SELECT * FROM po_requests WHERE 1=1`;
      const params: any[] = [];

      if (view === 'my') {
        params.push(user.id);
        queryStr += ` AND requester_id = $${params.length}`;
      }

      if (status) {
        params.push(status);
        queryStr += ` AND status = $${params.length}`;
      }

      if (user.role === 'admin' || user.role === 'software_team' || user.role === 'purchase_team') {
        // Admins, software team and purchase team see all requests
      } else if (view !== 'my') {
        params.push(user.id);
        queryStr += ` AND project_id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $${params.length})`;
      }

      queryStr += ` ORDER BY created_at DESC`;

      const result = await query(queryStr, params);

      // For each request, optionally fetch item count
      const requests = result.rows;

      res.json({ poRequests: requests });
    } catch (err) {
      console.error("GET /api/po-requests error:", err);
      res.status(500).json({ message: "Failed to load PO Requests" });
    }
  });

  // GET /api/po-requests/:id - Get a single PO Request and its items
  app.get("/api/po-requests/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const reqResult = await query(`SELECT * FROM po_requests WHERE id::text = $1`, [id]);
      if (reqResult.rows.length === 0) {
        return res.status(404).json({ message: "PO Request not found" });
      }

      const itemsResult = await query(
        `SELECT i.*, i.original_qty, m.hsn_code, m.sac_code, m.shop_id, s.name as shop_name, s.location as shop_location, s.gstNo as shop_gstin
         FROM po_request_items i
         LEFT JOIN materials m ON i.material_id::text = m.id::text
         LEFT JOIN shops s ON m.shop_id::text = s.id::text
         WHERE i.po_request_id::text = $1 
         ORDER BY i.created_at ASC`,
        [id]
      );

      res.json({
        poRequest: reqResult.rows[0],
        items: itemsResult.rows
      });
    } catch (err) {
      console.error(`[GET /api/po-requests/:id] Error for ID ${req.params.id}:`, err);
      res.status(500).json({ message: "Failed to load PO Request details" });
    }
  });

  // PUT /api/po-requests/:id/items - Update PO Request items (Revise)
  app.put("/api/po-requests/:id/items", authMiddleware, requireRole('admin', 'purchase_team'), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { items, deliver_to, payment_terms, terms_conditions } = req.body;

      if (items && Array.isArray(items)) {
        // Update each item
        for (const item of items) {
          await query(
            `UPDATE po_request_items SET qty = $1, remarks = $2, rate = $3, updated_at = NOW() WHERE id = $4 AND po_request_id = $5`,
            [item.qty, item.remarks || null, item.rate || null, item.id, id]
          );
        }
      }

      // Update the request with main fields
      await query(
        `UPDATE po_requests 
         SET deliver_to = COALESCE($1, deliver_to), 
             payment_terms = COALESCE($2, payment_terms), 
             terms_conditions = COALESCE($3, terms_conditions),
             updated_at = NOW() 
         WHERE id = $4`,
        [deliver_to, payment_terms, terms_conditions, id]
      );

      res.json({ message: "PO Request updated successfully" });
    } catch (err) {
      console.error("PUT /api/po-requests/:id/items error:", err);
      res.status(500).json({ message: "Failed to update PO Request items" });
    }
  });

  // PATCH /api/po-requests/:id/status - Update PO Request status
  app.patch("/api/po-requests/:id/status", authMiddleware, requireRole('admin', 'software_team', 'purchase_team'), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status } = req.body; // 'approved' or 'rejected'

      if (!status) {
        return res.status(400).json({ message: "Status is required" });
      }

      const result = await query(
        `UPDATE po_requests SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [status, id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "PO Request not found" });
      }

      res.json({ message: `PO Request ${status}`, poRequest: result.rows[0] });
    } catch (err) {
      console.error("PATCH /api/po-requests/:id/status error:", err);
      res.status(500).json({ message: "Failed to update PO Request status" });
    }
  });

  // POST /api/po-requests/:id/generate-po - Generate PO from Approved Request
  app.post("/api/po-requests/:id/generate-po", authMiddleware, requireRole('admin', 'purchase_team'), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { vendorId, vendorName, itemsWithRates } = req.body;
      const user = (req as any).user;

      // 1. Validate PO Request
      const reqResult = await query(`SELECT * FROM po_requests WHERE id = $1`, [id]);
      if (reqResult.rows.length === 0) {
        return res.status(404).json({ message: "PO Request not found" });
      }
      const poReq = reqResult.rows[0];

      if (poReq.status !== 'approved') {
        return res.status(400).json({ message: "Only approved PO requests can generate POs" });
      }

      if (!vendorId) {
        return res.status(400).json({ message: "Vendor ID is required" });
      }

      // 2. Generate PO Number
      const poCountRes = await query(`SELECT COUNT(*) FROM purchase_orders`);
      const poNumStr = String(parseInt(poCountRes.rows[0].count) + 1).padStart(3, "0");
      const generatedPoNumber = `Anx-${new Date().getFullYear()}-${poNumStr}`;

      // 3. Calculate Totals based on matching selected rates
      let subtotal = 0;
      const finalItems = [];

      for (const item of itemsWithRates) { // Expecting { poRequestItemId, rate, qty }
        const itemRes = await query(`SELECT * FROM po_request_items WHERE id = $1 AND po_request_id = $2`, [item.poRequestItemId, id]);
        if (itemRes.rows.length > 0) {
          const dbItem = itemRes.rows[0];
          const qty = item.qty || dbItem.qty;
          const rate = item.rate || 0;
          const amount = qty * rate;
          subtotal += amount;

          finalItems.push({
            material_id: dbItem.material_id, // Ensure material_id is carried forward
            item: dbItem.item,
            description: dbItem.remarks || '',
            unit: dbItem.unit,
            qty: qty,
            rate: rate,
            amount: amount
          });
        }
      }

      // 4. Create PO (Draft initially or Generated directly?)
      const poCreateRes = await query(
        `INSERT INTO purchase_orders 
         (po_number, project_id, project_name, vendor_id, vendor_name, subtotal, tax, total, status, requested_by) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [generatedPoNumber, poReq.project_id, poReq.project_name, vendorId, vendorName || vendorId, subtotal, 0, subtotal, 'draft', poReq.requester_name]
      );
      const newPo = poCreateRes.rows[0];

      // 5. Create PO Items
      for (const fItem of finalItems) {
        await query(
          `INSERT INTO purchase_order_items 
           (po_id, material_id, item, description, unit, qty, original_qty, rate, amount, qty_modified, gst_percentage) 
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [newPo.id, fItem.material_id, fItem.item, fItem.description, fItem.unit, fItem.qty, fItem.qty, fItem.rate, fItem.amount, false, 18]
        );
      }

      // 6. Update PO Request Status
      await query(`UPDATE po_requests SET status = 'po_generated', updated_at = NOW() WHERE id = $1`, [id]);

      res.status(201).json({ message: "Purchase Order generated successfully", po: newPo });
    } catch (err) {
      console.error("POST /api/po-requests/:id/generate-po error:", err);
      res.status(500).json({ message: "Failed to generate PO from request" });
    }
  });


  // POST /api/purchase-orders/:id/revise - Revise PO Items and Qty
  app.post("/api/purchase-orders/:id/revise", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { items, reason, deletedItems, delivery_date, shippingAddress, paymentTerms, vendor_id, vendor_name, changeReasons } = req.body;
      const user = (req as any).user;

      // Direct POs are changed via Edit (Draft/Rejected) only; never revised.
      const wfError = await guardManualPoRevise(id);
      if (wfError) return res.status(wfError.code).json({ message: wfError.message });

      // 1. Get existing PO
      const poRes = await query(`SELECT * FROM purchase_orders WHERE id = $1`, [id]);
      if (poRes.rows.length === 0) {
        return res.status(404).json({ message: "Purchase Order not found" });
      }
      const existingPo = poRes.rows[0];

      // 2. Generate new PO Number (-R1, -R2, etc)
      let revCount = 1;
      let defCount = 1;
      let originalPoNumber = existingPo.po_number;
      let basePoNumber = originalPoNumber;

      const revMatch = basePoNumber.match(/-R(\d+)$/);
      if (revMatch) {
        revCount = parseInt(revMatch[1], 10) + 1;
        basePoNumber = basePoNumber.replace(/-R\d+$/, "");
      }
      const newPoNumber = `${basePoNumber}-R${revCount}`;

      // Look up existing deferred POs for numbering
      const defRes = await query(`SELECT boq_number FROM (SELECT po_number as boq_number FROM purchase_orders WHERE po_number LIKE $1) as tmp ORDER BY boq_number DESC LIMIT 1`, [`${basePoNumber}-Deferred%`]);
      if (defRes.rows.length > 0) {
        const dMatch = defRes.rows[0].boq_number.match(/-Deferred(\d+)$/);
        if (dMatch) defCount = parseInt(dMatch[1], 10) + 1;
      }


      // 3. Determine new status
      let hasIncrease = false;
      const existingItemsRes = await query(`SELECT * FROM purchase_order_items WHERE po_id = $1`, [id]);
      const existingItems = existingItemsRes.rows;

      for (const item of items) {
        const original = existingItems.find((i: any) => i.id === item.id);
        if (original && parseFloat(item.qty) > parseFloat(original.qty)) {
          hasIncrease = true;
          break;
        }
      }

      const newStatus = "draft";

      // Auto-generate Change Summary
      let changeSummary = "Change Log:\n";
      for (const item of items) {
        const original = existingItems.find((i: any) =>
          (i.item || i.item_name) === (item.item || item.item_name) && i.description === item.description
        );
        if (original) {
          const oldQty = parseFloat(original.qty);
          const newQty = parseFloat(item.qty);
          const oldRate = parseFloat(original.rate);
          const newRate = parseFloat(item.rate);
          let changes = [];
          if (oldQty !== newQty) changes.push(`Qty changed from ${oldQty} to ${newQty}`);
          if (oldRate !== newRate) changes.push(`Rate changed from ${oldRate} to ${newRate}`);
          if (changes.length > 0) {
            changeSummary += `- ${item.item || item.item_name}: ${changes.join(', ')}\n`;
          }
        } else {
          changeSummary += `- Added new item: ${item.item || item.item_name} (Qty: ${item.qty})\n`;
        }
      }

      if (deletedItems && deletedItems.length > 0) {
        for (const ditem of deletedItems) {
          changeSummary += `- Removed item: ${ditem.item || ditem.item_name} (Qty: ${ditem.qty}) -> Moved to Deferred PO\n`;
        }
      }

      const finalComments = `${reason ? reason + "\n\n" : ""}${changeSummary}`;
      const approvalComments = hasIncrease ? finalComments : (reason ? finalComments : existingPo.approval_comments);

      // Calculate new total
      let totalAmount = 0;
      for (const item of items) {
        totalAmount += parseFloat(item.amount) || (parseFloat(item.qty) * parseFloat(item.rate)) || 0;
      }

      const finalVendorId = vendor_id || existingPo.vendor_id;
      const finalVendorName = vendor_name || existingPo.vendor_name;

      console.log(`[revise-po] Attempting revision for PO ${id}. New PO Number: ${newPoNumber}. Vendor: ${finalVendorName}`);

      // 4. Create new PO
      const newPoRes = await query(
        `INSERT INTO purchase_orders (po_number, project_id, project_name, vendor_id, vendor_name, subtotal, total, status, requested_by, approval_comments, delivery_date, shipping_address, payment_terms) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
        [newPoNumber, existingPo.project_id, existingPo.project_name, finalVendorId, finalVendorName, totalAmount, totalAmount, newStatus, existingPo.requested_by, approvalComments, delivery_date || null, shippingAddress || null, paymentTerms || null]
      );
      const newPo = newPoRes.rows[0];
      console.log(`[revise-po] New PO created with ID: ${newPo.id}`);

      // 5. Insert new items
      for (const item of items) {
        // Find if this item existed in the previous PO
        const originalItem = existingItems.find((ei: any) =>
          (ei.id === item.id) ||
          (ei.material_id && ei.material_id === item.material_id) ||
          ((ei.item || ei.item_name) === (item.item || item.item_name) && ei.description === item.description)
        );

        let originalQty = parseFloat(item.qty);
        let qtyModified = false;

        if (originalItem) {
          // Carry forward the FIRST original_qty recorded in the chain
          originalQty = parseFloat(originalItem.original_qty || originalItem.qty);
          // qty_modified is true if current qty differs from original_qty
          qtyModified = parseFloat(item.qty) !== originalQty;
        }

        const itemRes = await query(
          `INSERT INTO purchase_order_items (po_id, material_id, item, description, unit, qty, original_qty, rate, amount, hsn_code, sac_code, qty_modified, gst_percentage) 
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
          [newPo.id, item.material_id || item.id || null, item.item || item.item_name, item.description || null, item.unit || null, item.qty, originalQty, item.rate, item.amount, item.hsn_code || null, item.sac_code || null, qtyModified, item.tax_rate ?? item.gst_percentage ?? 18]
        );

        if (originalItem && parseFloat(originalItem.rate) !== parseFloat(item.rate)) {
          await query(
            `INSERT INTO po_rate_change_history (po_id, po_number, po_item_id, item_name, vendor_name, original_rate, reduced_rate, reason, status, changed_by, changed_by_name)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              newPo.id,
              newPoNumber,
              itemRes.rows[0].id,
              item.item || item.item_name,
              finalVendorName,
              parseFloat(originalItem.rate),
              parseFloat(item.rate),
              reason || "Revised during PO Revise Flow",
              "approved",
              user.id,
              user.fullName || user.username
            ]
          );
        }
      }

      // 5.5 Handle deleted items (Defer them)
      if (deletedItems && deletedItems.length > 0) {
        const deferredPoNumber = `${basePoNumber}-Deferred${defCount}`;
        let deferredTotal = 0;
        for (const ditem of deletedItems) {
          deferredTotal += parseFloat(ditem.amount) || (parseFloat(ditem.qty || 0) * parseFloat(ditem.rate || 0)) || 0;
        }

        const defPoRes = await query(
          `INSERT INTO purchase_orders (po_number, project_id, project_name, vendor_id, vendor_name, subtotal, total, status, requested_by, approval_comments) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
          [deferredPoNumber, existingPo.project_id, existingPo.project_name, finalVendorId, finalVendorName, deferredTotal, deferredTotal, "draft", existingPo.requested_by, "Items deferred due to budget constraints during revision."]
        );
        const defPo = defPoRes.rows[0];

        for (const ditem of deletedItems) {
          const originalItem = existingItems.find((ei: any) => ei.id === ditem.id);
          const originalQty = originalItem ? parseFloat(originalItem.original_qty || originalItem.qty) : parseFloat(ditem.qty);
          const qtyModified = originalItem ? (parseFloat(ditem.qty) !== originalQty) : false;

          await query(
            `INSERT INTO purchase_order_items (po_id, material_id, item, description, unit, qty, original_qty, rate, amount, hsn_code, sac_code, qty_modified, gst_percentage) 
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [defPo.id, ditem.material_id || ditem.id || null, ditem.item || ditem.item_name, ditem.description || null, ditem.unit || null, ditem.qty, originalQty, ditem.rate, ditem.amount, ditem.hsn_code || null, ditem.sac_code || null, qtyModified, ditem.tax_rate ?? ditem.gst_percentage ?? 18]
          );
        }
      }

      // 5.9 Record what changed (added / removed / qty / rate) with reasons in the PO history.
      // History is best-effort: a failure here must never undo the revision itself.
      try {
        await ensurePoChangeHistoryTable();
        const num = (v: any) => parseFloat(v) || 0;
        const pairs: Parameters<typeof pairChanges>[0] = [];
        const matchedOldIds = new Set<string>();
        for (const item of items) {
          const name = item.item || item.item_name;
          const orig = existingItems.find((ei: any) => ei.id === item.id) ||
            existingItems.find((ei: any) => !matchedOldIds.has(ei.id) && (ei.item || ei.item_name) === name && (ei.description || "") === (item.description || ""));
          if (orig) matchedOldIds.add(orig.id);
          pairs.push({
            before: orig ? { name: orig.item || orig.item_name, qty: num(orig.qty), rate: num(orig.rate), amount: num(orig.amount) } : null,
            after: { name, qty: num(item.qty), rate: num(item.rate), amount: num(item.amount) || num(item.qty) * num(item.rate) },
          });
        }
        for (const d of deletedItems || []) {
          pairs.push({ before: { name: d.item || d.item_name, qty: num(d.qty), rate: num(d.rate), amount: num(d.amount) || num(d.qty) * num(d.rate) }, after: null });
        }
        await recordPoChanges(
          { query },
          { id: newPo.id, po_number: newPoNumber, project_id: existingPo.project_id, project_name: existingPo.project_name, vendor_name: finalVendorName },
          pairChanges(pairs),
          changeReasons && typeof changeReasons === "object" ? changeReasons : {},
          reason || "",
          "revise",
          user
        );
      } catch (histErr) {
        console.error("[revise-po] failed to write PO change history:", histErr);
      }

      // 5.95 Rate / shop changes go to Materials Approval (additive, best-effort: never affects the revision).
      try {
        const rcReasons: Record<string, string> = changeReasons && typeof changeReasons === "object" ? changeReasons : {};
        await submitPoMaterialChangeRequests({
          po: { id: newPo.id, po_number: newPoNumber, project_name: existingPo.project_name },
          prevShopId: existingPo.vendor_id ? String(existingPo.vendor_id) : null,
          newShopId: finalVendorId ? String(finalVendorId) : null,
          lines: (items || []).map((item: any) => {
            const orig = existingItems.find((ei: any) => ei.id === item.id) ||
              existingItems.find((ei: any) => (ei.item || ei.item_name) === (item.item || item.item_name) && (ei.description || "") === (item.description || ""));
            const nm = String(item.item || item.item_name || "");
            return {
              materialId: item.material_id || (orig && orig.material_id) || null,
              name: nm,
              prevRate: orig ? parseFloat(orig.rate) : null,
              newRate: parseFloat(item.rate),
              reason: rcReasons[`rate_changed|${nm.trim().toLowerCase()}`] || (reason ? String(reason) : null),
            };
          }),
          user,
        });
      } catch (poReqErr) {
        console.error("[revise-po] PO material change requests failed (ignored):", poReqErr);
      }

      // 6. Update old PO status
      await query(`UPDATE purchase_orders SET status = 'revised', updated_at = NOW() WHERE id = $1`, [id]);

      res.status(201).json({ message: "PO Revised successfully", newPo });
    } catch (err) {
      console.error("POST /api/purchase-orders/:id/revise error:", err);
      res.status(500).json({ message: "Failed to revise PO" });
    }
  });

  // GET /api/purchase-orders/rate-reductions - Fetch all rate reduction requests for admin history
  app.get("/api/purchase-orders/rate-reductions", authMiddleware, requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const result = await query(
        `SELECT h.*, po.project_name, po.status as po_status 
         FROM po_rate_change_history h 
         LEFT JOIN purchase_orders po ON h.po_id = po.id 
         ORDER BY h.changed_at DESC`
      );
      res.json({ rateReductions: result.rows });
    } catch (err) {
      console.error("GET /api/purchase-orders/rate-reductions error:", err);
      res.status(500).json({ message: "Failed to fetch rate reduction history" });
    }
  });

  // POST /api/purchase-orders/:id/rate-reductions - Submit a new rate reduction request
  app.post("/api/purchase-orders/:id/rate-reductions", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { rateReductions } = req.body;
      const user = (req as any).user;

      const wfError = await guardManualPoRateChange(id);
      if (wfError) return res.status(wfError.code).json({ message: wfError.message });

      if (!rateReductions || !rateReductions.length) {
        return res.status(400).json({ message: "No rate reductions provided" });
      }

      // 1. Get PO details
      const poRes = await query(`SELECT po_number, project_name, vendor_name FROM purchase_orders WHERE id = $1`, [id]);
      if (poRes.rows.length === 0) {
        return res.status(404).json({ message: "Purchase order not found" });
      }
      const po = poRes.rows[0];

      // 2. Insert reduction requests
      for (const reduction of rateReductions) {
        await query(
          `INSERT INTO po_rate_change_history 
           (po_id, po_item_id, po_number, project_name, vendor_name, item_name, original_rate, reduced_rate, reduction_amount, reason, status, changed_by, changed_by_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            id,
            reduction.poItemId,
            po.po_number,
            po.project_name,
            po.vendor_name,
            reduction.itemName,
            reduction.originalRate,
            reduction.reducedRate,
            reduction.originalRate - reduction.reducedRate,
            reduction.reason,
            'pending',
            user.id,
            user.fullName || user.username
          ]
        );
      }

      res.status(201).json({ message: "Rate reduction request submitted successfully" });
    } catch (err) {
      console.error("POST /api/purchase-orders/:id/rate-reductions error:", err);
      res.status(500).json({ message: "Failed to submit rate reduction request" });
    }
  });

  // POST /api/purchase-orders/rate-reductions/:id/approve - Approve or reject a rate reduction
  app.post("/api/purchase-orders/rate-reductions/:id/approve", authMiddleware, requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { approve, comment } = req.body;
      const user = (req as any).user;

      const status = approve ? 'approved' : 'rejected';

      // 1. Get the request
      const reqRes = await query(`SELECT * FROM po_rate_change_history WHERE id = $1`, [id]);
      if (reqRes.rows.length === 0) {
        return res.status(404).json({ message: "Rate reduction request not found" });
      }
      const request = reqRes.rows[0];

      if (request.status !== 'pending') {
        return res.status(400).json({ message: `Request is already ${request.status}` });
      }

      await query('BEGIN');

      try {
        // 2. Update the request status
        await query(
          `UPDATE po_rate_change_history 
           SET status = $1, admin_comments = $2, approved_by = $3, approved_by_name = $4, approved_at = NOW() 
           WHERE id = $5`,
          [status, comment || null, user.id, user.fullName || user.username, id]
        );

        // 3. If approved, update the PO item rate and PO total amount
        if (approve) {
          // Update item
          await query(
            `UPDATE purchase_order_items 
             SET rate = $1, amount = qty * $1 
             WHERE id = $2`,
            [request.reduced_rate, request.po_item_id]
          );

          // Recalculate PO total
          const poTotalRes = await query(
            `SELECT SUM(amount) as new_total FROM purchase_order_items WHERE po_id = $1`,
            [request.po_id]
          );
          const newTotal = poTotalRes.rows[0].new_total || 0;

          await query(
            `UPDATE purchase_orders SET subtotal = $1, total = $1 WHERE id = $2`,
            [newTotal, request.po_id]
          );
        }

        await query('COMMIT');
        res.json({ message: `Rate reduction ${status} successfully` });
      } catch (err) {
        await query('ROLLBACK');
        throw err;
      }
    } catch (err) {
      console.error("POST /api/purchase-orders/rate-reductions/:id/approve error:", err);
      res.status(500).json({ message: "Failed to process rate reduction approval" });
    }
  });

  // GET /api/purchase-orders - List all purchase orders (with optional status filter)
  app.get("/api/purchase-orders", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { status } = req.query;
      const user = (req as any).user;
      let queryStr = `
        SELECT po.*, po.total as total_amount, p.name as project_name,
        COALESCE(po.vendor_name, s.name, po.vendor_id) as vendor_name,
        COALESCE(po.version_number::TEXT, (
          SELECT CAST(v.version_number AS TEXT)
          FROM boq_versions v
          WHERE v.id::TEXT = po.version_id::TEXT
          LIMIT 1
        )) as version_number,
        COALESCE(
          (SELECT v.is_last_final FROM boq_versions v WHERE v.id::TEXT = po.version_id::TEXT LIMIT 1),
          true
        ) as is_current_final_version,
        (SELECT STRING_AGG(item, ' ') FROM purchase_order_items WHERE po_id = po.id) as materials_list
        FROM purchase_orders po
        LEFT JOIN boq_projects p ON po.project_id = p.id
        LEFT JOIN shops s ON(po.vendor_id:: text = s.id:: text OR TRIM(s.name) = TRIM(po.vendor_name))
        `;
      const params: any[] = [];
      const whereConditions: string[] = [];

      if (status) {
        whereConditions.push(`po.status = $${params.length + 1}`);
        params.push(status);
      }

      const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];
      if (!privilegedRoles.includes(user.role)) {
        whereConditions.push(`po.project_id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $${params.length + 1})`);
        params.push(user.id);
      }

      if (whereConditions.length > 0) {
        queryStr += ` WHERE ` + whereConditions.join(" AND ");
      }

      queryStr += ` ORDER BY po.created_at DESC`;

      const result = await query(queryStr, params);
      res.json({ purchaseOrders: result.rows });
    } catch (err) {
      console.error("GET /api/purchase-orders error:", err);
      res.status(500).json({ message: "Failed to load purchase orders" });
    }
  });

  // GET /api/purchase-orders/:id - Get a single purchase order and its items
  app.get("/api/purchase-orders/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      // Fetch the PO header with detailed shop information
      const poResult = await query(
        `SELECT po.*, po.total as total_amount,
        p.name as project_name, p.client as project_client, p.location as project_location,
        COALESCE(po.vendor_name, s.name, po.vendor_id) as vendor_name,
        CASE WHEN COALESCE(po.source, '') = 'manual' THEN po.version_number
        ELSE COALESCE(po.version_number, (
          SELECT CAST(v.version_number AS TEXT)
          FROM boq_versions v
          WHERE v.project_id = po.project_id AND v.created_at <= po.created_at
          ORDER BY v.created_at DESC
          LIMIT 1
        )) END as version_number,
        CASE WHEN COALESCE(po.source, '') = 'manual' THEN po.version_id
        ELSE COALESCE(po.version_id, (
          SELECT CAST(v.id AS TEXT)
          FROM boq_versions v
          WHERE v.project_id = po.project_id AND v.created_at <= po.created_at
          ORDER BY v.created_at DESC
          LIMIT 1
        )) END as version_id,
        s.location as vendor_location, s.new_location as vendor_new_location, s.city as vendor_city,
        s.state as vendor_state, s.pincode as vendor_pincode, s.gstno as vendor_gstin,
        s.contactnumber as vendor_phone, s.phonecountrycode as vendor_phone_code,
        s.terms_and_conditions as vendor_terms
         FROM purchase_orders po
         LEFT JOIN boq_projects p ON po.project_id = p.id
         LEFT JOIN shops s ON(po.vendor_id:: text = s.id:: text OR TRIM(s.name) = TRIM(po.vendor_name))
         WHERE po.id = $1`,
        [id]
      );

      if (poResult.rows.length === 0) {
        res.status(404).json({ message: "Purchase order not found" });
        return;
      }

      // Fetch the PO items
      const itemsResult = await query(
        `SELECT poi.*, m.technicalspecification as technical_specification 
         FROM purchase_order_items poi 
         LEFT JOIN materials m ON poi.material_id = m.id::text 
         WHERE poi.po_id = $1 ORDER BY poi.created_at ASC`,
        [id]
      );

      // Fetch Related PO Versions
      const currentPo = poResult.rows[0];
      let fullPoNumber = currentPo.po_number;
      let basePoNumber = fullPoNumber.split('-R')[0].split('-Deferred')[0].split('-R')[0].trim();

      const relatedPosResult = await query(
        `SELECT id, po_number, status, total, approval_comments, created_at 
         FROM purchase_orders 
         WHERE (TRIM(po_number) ILIKE $1 OR TRIM(po_number) ILIKE $4) 
           AND id::text != $2::text
           AND project_id = $3
         ORDER BY created_at DESC`,
        [`${basePoNumber}%`, id, currentPo.project_id, `%${basePoNumber}%`]
      );

      console.log(`[debug-related-po] Base: ${basePoNumber}, Current: ${fullPoNumber}, Project: ${currentPo.project_id}, Found: ${relatedPosResult.rows.length}`);

      // Fetch Parent PO Items for Change Tracking
      let parentItems: any[] = [];
      const revMatch = fullPoNumber.match(/-R(\d+)$/);
      if (revMatch) {
        const revNum = parseInt(revMatch[1], 10);
        let parentNumber = revNum === 1
          ? fullPoNumber.replace(/-R\d+$/, "")
          : fullPoNumber.replace(/-R\d+$/, `-R${revNum - 1}`);

        const parentRes = await query(
          `SELECT id FROM purchase_orders WHERE po_number = $1 AND project_id = $2 LIMIT 1`,
          [parentNumber, currentPo.project_id]
        );

        if (parentRes.rows.length > 0) {
          const pItemsResult = await query(
            `SELECT * FROM purchase_order_items WHERE po_id = $1`,
            [parentRes.rows[0].id]
          );
          parentItems = pItemsResult.rows;
        }
      }

      // Fetch BOM Items for original quantity reference
      let bomItems: any[] = [];
      if (currentPo.version_id) {
        const bomResult = await query(
          `SELECT * FROM boq_items WHERE version_id = $1`,
          [currentPo.version_id]
        );

        for (const boqItem of bomResult.rows) {
          const tableData = typeof boqItem.table_data === 'string' ? JSON.parse(boqItem.table_data) : boqItem.table_data;

          if (tableData.materialLines && tableData.targetRequiredQty !== undefined) {
            const base = Number(tableData.baseRequiredQty || tableData.configBasis?.baseRequiredQty || 1);
            const target = Number(tableData.targetRequiredQty) || 0;

            if (Array.isArray(tableData.materialLines)) {
              tableData.materialLines.forEach((l: any) => {
                const baseQty = Number(l.baseQty || l.qty || 0);
                const applyR = l.apply_rounding !== undefined ? Boolean(l.apply_rounding) : true;
                const roundedQtyAtBasis = applyR ? ceilQty(baseQty) : baseQty;
                const perUnitQty = l.perUnitQty !== undefined ? Number(l.perUnitQty) : (base > 0 ? roundedQtyAtBasis / base : 0);
                const theoreticalQty = perUnitQty * target;

                const itemName = l.name || l.material_name;
                const desc = l.description || "";
                const existing = bomItems.find(i => i.item === itemName && i.description === desc);
                if (existing) {
                  existing.qty += theoreticalQty;
                } else {
                  bomItems.push({
                    item: itemName,
                    description: desc,
                    qty: theoreticalQty,
                    unit: l.unit
                  });
                }
              });
            }

            if (Array.isArray(tableData.step11_items)) {
              tableData.step11_items.filter((it: any) => it.manual).forEach((it: any) => {
                const itemName = it.item || it.title;
                const desc = it.description || "";
                const qty = Number(it.qty || 0);

                const existing = bomItems.find(i => i.item === itemName && i.description === desc);
                if (existing) {
                  existing.qty += qty;
                } else {
                  bomItems.push({
                    item: itemName,
                    description: desc,
                    qty: qty,
                    unit: it.unit
                  });
                }
              });
            }
          }
        }
      }

      // Fetch rate reduction requests
      const rateReductionsRes = await query(
        `SELECT * FROM po_rate_change_history WHERE po_id = $1 ORDER BY changed_at DESC`,
        [id]
      );

      res.json({
        purchaseOrder: currentPo,
        items: itemsResult.rows,
        relatedPos: /-B\d+/.test(currentPo.po_number)
          ? relatedPosResult.rows
          : relatedPosResult.rows.filter((r: any) => !/-B\d+/.test(r.po_number)),
        parentItems: parentItems,
        bomItems: bomItems,
        rateReductions: rateReductionsRes.rows
      });
    } catch (err) {
      console.error("GET /api/purchase-orders/:id error:", err);
      res.status(500).json({ message: "Failed to load purchase order details" });
    }
  });

  // PATCH /api/purchase-orders/:id/status - Update purchase order status
  app.patch("/api/purchase-orders/:id/status", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, delivery_date, dc_number, dc_date } = req.body;

      // Direct (Create Purchase Order) POs follow Draft -> Pending Approval -> Approved.
      // No-op for every other kind of PO.
      if (status !== undefined) {
        const wfError = await guardManualPoStatusChange(id, status, (req as any).user);
        if (wfError) return res.status(wfError.code).json({ message: wfError.message });
      }

      const setFields: string[] = [];
      const params: any[] = [];
      let paramCount = 1;

      if (status !== undefined) {
        setFields.push(`status = $${paramCount++}`);
        params.push(status);

        // Auto-sync the tracker's internal delivery_status to completed
        if (status === "delivered") {
          setFields.push(`delivery_status = $${paramCount++}`);
          params.push('completed');
        }
      }
      if (delivery_date !== undefined) {
        setFields.push(`delivery_date = $${paramCount++}`);
        params.push(delivery_date || null);
      }
      if (dc_number !== undefined) {
        setFields.push(`dc_number = $${paramCount++}`);
        params.push(dc_number || null);
      }
      if (dc_date !== undefined) {
        setFields.push(`dc_date = $${paramCount++}`);
        params.push(dc_date || null);
      }

      if (setFields.length === 0) {
        return res.status(400).json({ message: "No fields to update" });
      }

      params.push(id);
      const result = await query(
        `UPDATE purchase_orders SET ${setFields.join(', ')}, updated_at = NOW() WHERE id = $${paramCount} RETURNING * `,
        params
      );

      if (result.rows.length === 0) {
        res.status(404).json({ message: "Purchase order not found" });
        return;
      }

      // Direct PO submitted / resubmitted for approval -> e-mail Admin + Presales (non-blocking)
      if (status === "pending_approval" && result.rows[0].source === "manual") {
        notifyDirectPoSubmitted(String(id), (req as any).user).catch(() => { });
      }

      // If the entire PO is marked as delivered, mark all its items as delivered too
      if (status === "delivered") {
        await query(
          `UPDATE po_delivery_materials 
           SET is_delivered = true, 
               delivered_at = COALESCE(delivered_at, NOW()) 
           WHERE po_id = $1 AND is_delivered = false`,
          [id]
        );
      }

      res.json({ purchaseOrder: result.rows[0] });
    } catch (err) {
      console.error("PATCH /api/purchase-orders/:id/status error:", err);
      res.status(500).json({ message: "Failed to update purchase order status" });
    }
  });

  // POST /api/purchase-orders/:id/move-to-delivery-tracker - Send a PO (and its project) to the Delivery Tracker
  app.post("/api/purchase-orders/:id/move-to-delivery-tracker", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const result = await query(
        `UPDATE purchase_orders
         SET moved_to_delivery_tracker = true,
             moved_to_tracker_at = NOW(),
             client_delivery_date = COALESCE(client_delivery_date, delivery_date),
             po_status = COALESCE(po_status, 'pending'),
             delivery_status = COALESCE(delivery_status, 'pending'),
             payment_status = COALESCE(payment_status, 'pending'),
             comparison_status = COALESCE(comparison_status, 'pending'),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id]
      );

      if (result.rows.length === 0) {
        res.status(404).json({ message: "Purchase order not found" });
        return;
      }

      // Snapshot the PO's items into po_delivery_materials the first time it's sent to the tracker
      // (idempotent — only copies if no materials exist for this PO yet)
      await query(
        `INSERT INTO po_delivery_materials (po_id, item_name, description, unit, qty)
         SELECT poi.po_id, poi.item, poi.description, poi.unit, poi.qty
         FROM purchase_order_items poi
         WHERE poi.po_id = $1
           AND NOT EXISTS (SELECT 1 FROM po_delivery_materials pdm WHERE pdm.po_id = $1)`,
        [id]
      );

      res.json({ message: "Purchase order moved to Delivery Tracker", purchaseOrder: result.rows[0] });
    } catch (err) {
      console.error("POST /api/purchase-orders/:id/move-to-delivery-tracker error:", err);
      res.status(500).json({ message: "Failed to move purchase order to Delivery Tracker" });
    }
  });

  // GET /api/delivery-tracker/projects - Projects that have at least one PO moved to the Delivery Tracker
  app.get("/api/delivery-tracker/projects", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const params: any[] = [];
      const whereConditions: string[] = [`po.moved_to_delivery_tracker = true`];

      const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team', 'site_engineer'];
      if (!privilegedRoles.includes(user.role)) {
        whereConditions.push(`po.project_id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $${params.length + 1})`);
        params.push(user.id);
      }

      const queryStr = `
        SELECT
          p.id as id,
          p.name as name,
          COUNT(po.id)::int as po_count,
          COUNT(po.id) FILTER (
            WHERE po.client_delivery_date IS NOT NULL
              AND po.client_delivery_date < CURRENT_DATE
              AND COALESCE(po.delivery_status, 'pending') != 'completed'
          )::int as overdue_count,
          COUNT(po.id) FILTER (WHERE COALESCE(po.delivery_status, 'pending') = 'completed')::int as completed_count
        FROM purchase_orders po
        LEFT JOIN boq_projects p ON po.project_id = p.id
        WHERE ${whereConditions.join(" AND ")}
        GROUP BY p.id, p.name
        ORDER BY p.name ASC
      `;

      const result = await query(queryStr, params);
      res.json({ projects: result.rows });
    } catch (err) {
      console.error("GET /api/delivery-tracker/projects error:", err);
      res.status(500).json({ message: "Failed to load Delivery Tracker projects" });
    }
  });

  // GET /api/delivery-tracker/purchase-orders?projectId=xxx - POs moved to Delivery Tracker for a project
  app.get("/api/delivery-tracker/purchase-orders", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { projectId } = req.query;
      const user = (req as any).user;

      if (!projectId) {
        res.status(400).json({ message: "projectId is required" });
        return;
      }

      const params: any[] = [projectId];
      const whereConditions: string[] = [`po.moved_to_delivery_tracker = true`, `po.project_id = $1`];

      const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team', 'site_engineer'];
      if (!privilegedRoles.includes(user.role)) {
        whereConditions.push(`po.project_id IN (SELECT project_id FROM user_project_permissions WHERE user_id = $${params.length + 1})`);
        params.push(user.id);
      }

      const queryStr = `
        SELECT po.*, po.total as total_amount, p.name as project_name,
        COALESCE(po.vendor_name, s.name, po.vendor_id) as vendor_name,
        (SELECT COUNT(*) FROM po_delivery_materials m WHERE m.po_id = po.id)::int as total_materials,
        (SELECT COUNT(*) FROM po_delivery_materials m WHERE m.po_id = po.id AND m.is_delivered = true)::int as delivered_materials
        FROM purchase_orders po
        LEFT JOIN boq_projects p ON po.project_id = p.id
        LEFT JOIN shops s ON(po.vendor_id::text = s.id::text OR TRIM(s.name) = TRIM(po.vendor_name))
        WHERE ${whereConditions.join(" AND ")}
        ORDER BY po.created_at DESC
      `;

      const result = await query(queryStr, params);
      res.json({ purchaseOrders: result.rows });
    } catch (err) {
      console.error("GET /api/delivery-tracker/purchase-orders error:", err);
      res.status(500).json({ message: "Failed to load Delivery Tracker purchase orders" });
    }
  });

  // PATCH /api/delivery-tracker/purchase-orders/:id - Inline edits for the Delivery Tracker table
  // (client delivery date, PO status, comparison status, payment status, and DC capture)
  app.patch("/api/delivery-tracker/purchase-orders/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const {
        client_delivery_date,
        po_status,
        payment_status,
        comparison_status,
        dc_number,
        dc_date,
      } = req.body;

      const setFields: string[] = [];
      const params: any[] = [];
      let paramCount = 1;

      if (client_delivery_date !== undefined) {
        setFields.push(`client_delivery_date = $${paramCount++}`);
        params.push(client_delivery_date || null);
      }
      if (po_status !== undefined) {
        setFields.push(`po_status = $${paramCount++}`);
        params.push(po_status || null);
      }
      if (payment_status !== undefined) {
        setFields.push(`payment_status = $${paramCount++}`);
        params.push(payment_status || null);
      }
      if (comparison_status !== undefined) {
        setFields.push(`comparison_status = $${paramCount++}`);
        params.push(comparison_status || null);
      }
      if (dc_number !== undefined) {
        setFields.push(`dc_number = $${paramCount++}`);
        params.push(dc_number || null);
      }
      if (dc_date !== undefined) {
        setFields.push(`dc_date = $${paramCount++}`);
        params.push(dc_date || null);
      }

      if (setFields.length === 0) {
        return res.status(400).json({ message: "No fields to update" });
      }

      params.push(id);
      const result = await query(
        `UPDATE purchase_orders SET ${setFields.join(', ')}, updated_at = NOW() WHERE id = $${paramCount} RETURNING *`,
        params
      );

      if (result.rows.length === 0) {
        res.status(404).json({ message: "Purchase order not found" });
        return;
      }

      res.json({ purchaseOrder: result.rows[0] });
    } catch (err) {
      console.error("PATCH /api/delivery-tracker/purchase-orders/:id error:", err);
      res.status(500).json({ message: "Failed to update Delivery Tracker fields" });
    }
  });

  // GET /api/delivery-tracker/purchase-orders/:id/materials - Materials checklist for a PO (the "shop" chevron)
  app.get("/api/delivery-tracker/purchase-orders/:id/materials", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const result = await query(
        `SELECT * FROM po_delivery_materials WHERE po_id = $1 ORDER BY created_at ASC`,
        [id]
      );
      res.json({ materials: result.rows });
    } catch (err) {
      console.error("GET /api/delivery-tracker/purchase-orders/:id/materials error:", err);
      res.status(500).json({ message: "Failed to load materials" });
    }
  });

  // PATCH /api/delivery-tracker/materials/:materialId - Toggle a single material's delivered state
  app.patch("/api/delivery-tracker/materials/:materialId", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { materialId } = req.params;
      const { is_delivered } = req.body;

      if (typeof is_delivered !== "boolean") {
        res.status(400).json({ message: "is_delivered (boolean) is required" });
        return;
      }

      const itemResult = await query(
        `UPDATE po_delivery_materials
         SET is_delivered = $1, delivered_at = CASE WHEN $1 THEN NOW() ELSE NULL END
         WHERE id = $2
         RETURNING *`,
        [is_delivered, materialId]
      );

      if (itemResult.rows.length === 0) {
        res.status(404).json({ message: "Material not found" });
        return;
      }

      const poId = itemResult.rows[0].po_id;

      // Recompute the parent PO's delivery_status from its materials
      const countsResult = await query(
        `SELECT COUNT(*)::int as total, COUNT(*) FILTER (WHERE is_delivered = true)::int as delivered
         FROM po_delivery_materials WHERE po_id = $1`,
        [poId]
      );
      const { total, delivered } = countsResult.rows[0];
      let newDeliveryStatus = "pending";
      let additionalUpdates = "";

      if (total > 0 && delivered === total) {
        newDeliveryStatus = "completed";
        additionalUpdates = ", status = 'delivered'"; // Mark PO as delivered if all items are delivered
      }
      else if (delivered > 0) {
        newDeliveryStatus = "partial";
        additionalUpdates = ", status = 'ordered'"; // Revert to ordered if partially delivered
      } else {
        additionalUpdates = ", status = 'ordered'"; // Revert to ordered if none delivered
      }

      const poResult = await query(
        `UPDATE purchase_orders SET delivery_status = $1${additionalUpdates}, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [newDeliveryStatus, poId]
      );

      res.json({
        material: itemResult.rows[0],
        purchaseOrder: poResult.rows[0],
        totalMaterials: total,
        deliveredMaterials: delivered,
        poStatusUpdated: true
      });
    } catch (err) {
      console.error("PATCH /api/delivery-tracker/materials/:materialId error:", err);
      res.status(500).json({ message: "Failed to update material delivery status" });
    }
  });

  // POST /api/purchase-orders/:id/approve - Approve or reject a purchase order
  app.post("/api/purchase-orders/:id/approve", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { approve, comment } = req.body;

      // Direct POs: Admin only, and only while pending approval. No-op for other POs.
      const wfError = await guardManualPoDecision(id, !!approve, comment, (req as any).user);
      if (wfError) return res.status(wfError.code).json({ message: wfError.message });

      const status = approve ? 'approved' : 'rejected';

      const result = await query(
        `UPDATE purchase_orders 
         SET status = $1, approval_comments = CASE WHEN $4::boolean THEN COALESCE($2::text, approval_comments) ELSE $2::text END, updated_at = NOW() 
         WHERE id = $3 RETURNING * `,
        [status, comment || null, id, !!approve]
      );

      if (result.rows.length === 0) {
        res.status(404).json({ message: "Purchase order not found" });
        return;
      }

      res.json({ message: `Purchase order ${status} successfully`, purchaseOrder: result.rows[0] });
    } catch (err) {
      console.error("POST /api/purchase-orders/:id/approve error:", err);
      res.status(500).json({ message: "Failed to process purchase order approval" });
    }
  });

  // DELETE /api/purchase-orders/:id - Delete a purchase order and its items
  app.delete("/api/purchase-orders/:id", authMiddleware, async (req: Request, res: Response) => {
    const { id } = req.params;
    try {
      // A PO that is in Zoho Books must never be deleted here: its Zoho copy would be left
      // behind with no record of it in this app.
      const zohoGuard = await query(
        "SELECT po_number, zoho_purchase_order_id, zoho_sync_status FROM purchase_orders WHERE id::text = $1",
        [id]
      );
      const guardRow = zohoGuard.rows[0];
      if (guardRow && (guardRow.zoho_purchase_order_id || guardRow.zoho_sync_status === "synced")) {
        return res.status(409).json({
          message: `${guardRow.po_number} is already synced to Zoho Books, so it cannot be deleted. Nothing was deleted.`,
          zohoSynced: true,
        });
      }
      await query("BEGIN");
      try {
        // Remove child items first
        await query("DELETE FROM purchase_order_items WHERE po_id = $1", [id]);
        const result = await query("DELETE FROM purchase_orders WHERE id = $1 RETURNING id", [id]);
        if (result.rows.length === 0) {
          await query("ROLLBACK");
          res.status(404).json({ message: "Purchase order not found" });
          return;
        }
        await query("COMMIT");
        res.json({ message: "Purchase order deleted successfully" });
      } catch (err) {
        await query("ROLLBACK");
        throw err;
      }
    } catch (err) {
      console.error("DELETE /api/purchase-orders/:id error:", err);
      res.status(500).json({ message: "Failed to delete purchase order" });
    }
  });

  // GET /api/purchase-orders/check-material-increases - Check if materials have increased qty in approved POs
  app.get("/api/purchase-orders/check-material-increases", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { materialIds } = req.query;
      if (!materialIds || typeof materialIds !== 'string') {
        return res.status(400).json({ message: "materialIds query parameter is required" });
      }

      const ids = materialIds.split(',').filter(id => id.trim());
      if (ids.length === 0) return res.json({ increases: {} });

      // Query for the latest approved PO item for each material
      // We exclude 'Deferred' POs as they are usually budget-split, not increases
      const result = await query(
        `SELECT DISTINCT ON (material_id) 
           material_id, qty, original_qty, po_id, p.po_number, p.updated_at
         FROM purchase_order_items poi
         JOIN purchase_orders p ON poi.po_id = p.id
         WHERE material_id = ANY($1) 
           AND p.status = 'approved'
           AND poi.qty_modified = true
           AND (poi.is_synced = false OR poi.is_synced IS NULL)
           AND p.po_number NOT LIKE '%Deferred%'
         ORDER BY material_id, p.updated_at DESC`,
        [ids]
      );

      const increases: Record<string, any> = {};
      result.rows.forEach((row: any) => {
        increases[row.material_id] = {
          qty: parseFloat(row.qty),
          originalQty: parseFloat(row.original_qty || row.qty),
          poNumber: row.po_number,
          poId: row.po_id,
          updatedAt: row.updated_at
        };
      });

      res.json({ increases });
    } catch (err) {
      console.error("GET /api/purchase-orders/check-material-increases error:", err);
      res.status(500).json({ message: "Failed to check material increases" });
    }
  });

  // POST /api/products/update-template-qty - Update product template with new quantity
  app.post("/api/products/update-template-qty", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { productId, materialId, newQty, originalQty, poId } = req.body;
      if (!productId || !materialId || newQty === undefined || originalQty === undefined) {
        return res.status(400).json({ message: "productId, materialId, newQty, and originalQty are required" });
      }

      const factor = parseFloat(newQty) / parseFloat(originalQty);
      if (isNaN(factor) || factor <= 0) {
        return res.status(400).json({ message: "Invalid quantity values for calculation" });
      }

      await query("BEGIN");
      try {
        // 1. Update product_step3_config_items
        const configRes = await query(`SELECT id FROM product_step3_config WHERE product_id = $1 LIMIT 1`, [productId]);
        if (configRes.rows.length > 0) {
          const configId = configRes.rows[0].id;
          await query(
            `UPDATE product_step3_config_items 
             SET qty = qty * $1, base_qty = base_qty * $1
             WHERE step3_config_id = $2 AND material_id = $3`,
            [factor, configId, materialId]
          );
        }

        // 2. Update step11_product_items (actual items in specific BOM versions)
        // Find the latest version for this product
        const step11Res = await query(`SELECT id FROM step11_products WHERE product_id = $1 ORDER BY updated_at DESC LIMIT 1`, [productId]);
        if (step11Res.rows.length > 0) {
          const step11Id = step11Res.rows[0].id;
          await query(
            `UPDATE step11_product_items 
             SET qty = qty * $1
             WHERE step11_product_id = $2 AND material_id = $3`,
            [factor, step11Id, materialId]
          );
        }

        // 3. Mark the PO item as synced to avoid duplicate prompts
        if (poId) {
          await query(
            `UPDATE purchase_order_items 
             SET is_synced = true 
             WHERE po_id = $1 AND material_id = $2`,
            [poId, materialId]
          );
        }

        await query("COMMIT");
        res.json({ message: "Product template and BOM quantities updated successfully", factor });
      } catch (err) {
        await query("ROLLBACK");
        throw err;
      }
    } catch (err) {
      console.error("POST /api/products/update-template-qty error:", err);
      res.status(500).json({ message: "Failed to update product template" });
    }
  });

  // ================= CHATBOT =================
  app.post("/api/bot-query", authMiddleware, async (req, res) => {
    try {
      const q = (req.body.query || "").toLowerCase().trim();
      let answer = "I'm sorry, I didn't understand that. You can ask me about material prices, availability, or products (e.g., 'price of MDF', 'do we have hinges', 'list restroom products').";

      // 1. HELP / GUIDE
      if (q.match(/help|guide|what can you do|how to use/i)) {
        answer = `**I'm your Assistant Bot!** I can help you find information quickly.

**Try asking me:**
- 💰 **Prices**: "Price of MDF 18mm"
- 📦 **Stock**: "Do we have hinges?"
- 📂 **Categories**: "List all categories"
- 🏗️ **Projects**: "How many projects?"
- 🏢 **Vendors**: "Info for Mohan Electricals"`;
      }
      // 2. PROJECT COUNT / LIST
      else if (q.match(/how many projects|list projects|active projects|show projects/i)) {
        const r = await query(`SELECT COUNT(*) as count FROM boq_projects`);
        const list = await query(`SELECT name FROM boq_projects ORDER BY created_at DESC LIMIT 5`);
        answer = `We have **${r.rows[0].count} total projects**.

**Recent Projects:**
${list.rows.map((row: any) => `- ${row.name}`).join('\n')}`;
      }
      // 3. CATEGORY LISTING
      else if (q.match(/list categories|show categories|what categories|all categories/i)) {
        const r = await query(`SELECT name FROM material_categories ORDER BY name ASC`);
        answer = `**Material Categories:**\n${r.rows.map((row: any) => `- ${row.name}`).join('\n')}`;
      }
      // 4. PRICE LOOKUP
      else if (q.match(/price of (.+)|cost of (.+)|rate of (.+)|how much is (.+)/i)) {
        const priceMatch = q.match(/price of (.+)|cost of (.+)|rate of (.+)|how much is (.+)/i);
        const matName = priceMatch![1] || priceMatch![2] || priceMatch![3] || priceMatch![4];
        const r = await query(`SELECT name, rate, unit FROM materials WHERE name ILIKE $1 LIMIT 5`, [`%${matName.trim()}%`]);
        if (r.rows.length === 0) {
          answer = `I couldn't find any material matching "**${matName}**".`;
        } else {
          answer = `**Price Results for "${matName}":**\n\n| Material | Rate | Unit |\n| :--- | :--- | :--- |\n` +
            r.rows.map((row: any) => `| ${row.name} | ₹${row.rate} | ${row.unit || 'unit'} |`).join('\n');
        }
      }
      // 5. VENDOR INFO
      else if (q.match(/info for (.+)|vendor (.+)|who is (.+)/i)) {
        const vendorMatch = q.match(/info for (.+)|vendor (.+)|who is (.+)/i);
        const vName = vendorMatch![1] || vendorMatch![2] || vendorMatch![3];
        const r = await query(`SELECT name, location, city, gstno FROM shops WHERE name ILIKE $1 LIMIT 1`, [`%${vName.trim()}%`]);
        if (r.rows.length === 0) {
          answer = `I couldn't find a vendor named "**${vName}**".`;
        } else {
          const v = r.rows[0];
          answer = `**Vendor Information:**
- **Name**: ${v.name}
- **Location**: ${v.location || 'N/A'}, ${v.city || ''}
- **GSTIN**: ${v.gstno || 'Not Provided'}`;
        }
      }
      // 6. AVAILABILITY
      else if (q.match(/do we have (.+)|is (.+) available|is (.+) in stock|any (.+)/i)) {
        const availMatch = q.match(/do we have (.+)|is (.+) available|is (.+) in stock|any (.+)/i);
        const matName = availMatch![1] || availMatch![2] || availMatch![3] || availMatch![4];
        const r = await query(`SELECT name FROM materials WHERE name ILIKE $1 LIMIT 5`, [`%${matName.trim()}%`]);
        if (r.rows.length === 0) {
          answer = `No, we don't have materials matching "**${matName}**" in our database.`;
        } else {
          answer = `**Yes, we have these matching items:**\n${r.rows.map((row: any) => '- ' + row.name).join('\n')}`;
        }
      }
      // 7. FALLBACK SEARCH
      else {
        const matRes = await query(`SELECT name, rate, unit FROM materials WHERE name ILIKE $1 LIMIT 3`, [`%${q}%`]);
        if (matRes.rows.length > 0) {
          answer = `I found these materials matching "**${q}**":\n${matRes.rows.map((row: any) => `- ${row.name} (₹${row.rate}/${row.unit || 'unit'})`).join('\n')}`;
        } else {
          const pRes = await query(`SELECT name FROM products WHERE name ILIKE $1 LIMIT 3`, [`%${q}%`]);
          if (pRes.rows.length > 0) {
            answer = `I found these products matching "**${q}**":\n${pRes.rows.map((p: any) => `- ${p.name}`).join('\n')}`;
          } else {
            answer = "I'm sorry, I couldn't find anything matching your query. Type **'help'** to see what I can do!";
          }
        }
      }

      res.json({ answer });
    } catch (err) {
      console.error("/api/bot-query error:", err);
      res.status(500).json({ error: "Failed to process query" });
    }
  });

  // ============================================================
  // DYNAMIC USER ACCESS CONTROL (Admin Panel Feature)
  // New tables only — no existing tables are touched.
  // ============================================================

  // Ensure user_management_registry table exists (entirely new)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS user_management_registry (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(36) NOT NULL UNIQUE,
        is_custom_managed BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_umr_user_id ON user_management_registry(user_id)`);
  } catch (err: unknown) {
    console.warn('[dynamic-access] Could not create user_management_registry:', (err as any)?.message || err);
  }

  // Ensure user_sidebar_permissions table exists (entirely new)
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS user_sidebar_permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(36) NOT NULL,
        module_name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, module_name)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_usp_user_id ON user_sidebar_permissions(user_id)`);
  } catch (err: unknown) {
    console.warn('[dynamic-access] Could not create user_sidebar_permissions:', (err as any)?.message || err);
  }

  // Ensure user_project_permissions table exists
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS user_project_permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(36) NOT NULL,
        project_id VARCHAR(100) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, project_id)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_upp_user_id ON user_project_permissions(user_id)`);
  } catch (err: unknown) {
    console.warn('[dynamic-access] Could not create user_project_permissions:', (err as any)?.message || err);
  }

  // Ensure current_project_id column exists in users table
  try {
  } catch (err: unknown) {
    console.warn('[dynamic-access] Could not add current_project_id to users:', (err as any)?.message || err);
  }

  /**
   * GET /api/admin/dynamic-access/pending-users
   * Returns users NOT yet in user_management_registry (excluding admin role)
   */
  app.get('/api/admin/dynamic-access/pending-users', authMiddleware, requireRole('admin'), async (_req: Request, res: Response) => {
    try {
      const result = await query(`
        SELECT u.id, u.username, u.role, u.full_name, u.created_at
        FROM users u
        WHERE u.role NOT IN ('admin', 'software_team')
          AND u.id NOT IN (SELECT user_id FROM user_management_registry)
        ORDER BY u.created_at DESC
      `);
      res.json({ users: result.rows });
    } catch (err) {
      console.error('/api/admin/dynamic-access/pending-users error:', err);
      res.status(500).json({ message: 'Failed to load pending users' });
    }
  });

  /**
   * GET /api/admin/dynamic-access/managed-users
   * Returns users already enrolled with their assigned modules
   */
  app.get('/api/admin/dynamic-access/managed-users', authMiddleware, requireRole('admin'), async (_req: Request, res: Response) => {
    try {
      const usersResult = await query(`
        SELECT u.id, u.username, u.role, u.full_name, umr.created_at as assigned_at
        FROM users u
        INNER JOIN user_management_registry umr ON umr.user_id = u.id
        ORDER BY umr.created_at DESC
      `);
      const users = usersResult.rows;
      // Attach permissions for each user
      for (const u of users) {
        const perms = await query(`SELECT module_name FROM user_sidebar_permissions WHERE user_id = $1 ORDER BY module_name`, [u.id]);
        u.modules = perms.rows.map((r: any) => r.module_name);

        const projects = await query(`SELECT project_id FROM user_project_permissions WHERE user_id = $1`, [u.id]);
        u.projects = projects.rows.map((r: any) => r.project_id);
      }
      res.json({ users });
    } catch (err) {
      console.error('/api/admin/dynamic-access/managed-users error:', err);
      res.status(500).json({ message: 'Failed to load managed users' });
    }
  });

  /**
   * GET /api/admin/dynamic-access/permissions/:userId
   * Returns the list of allowed module names for a specific user
   */
  app.get('/api/admin/dynamic-access/permissions/:userId', authMiddleware, requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const { userId } = req.params;
      const result = await query(`SELECT module_name FROM user_sidebar_permissions WHERE user_id = $1 ORDER BY module_name`, [userId]);
      res.json({ modules: result.rows.map((r: any) => r.module_name) });
    } catch (err) {
      console.error('/api/admin/dynamic-access/permissions/:userId error:', err);
      res.status(500).json({ message: 'Failed to load permissions' });
    }
  });

  /**
   * POST /api/admin/dynamic-access/assign
   * Body: { userId: string, modules: string[] }
   * Saves permissions and registers the user into user_management_registry
   */
  app.post('/api/admin/dynamic-access/assign', authMiddleware, requireRole('admin'), async (req: Request, res: Response) => {
    try {
      const { userId, modules } = req.body as { userId: string; modules: string[] };
      if (!userId) {
        res.status(400).json({ message: 'userId is required' });
        return;
      }

      // Enroll user in management registry (upsert)
      await query(`
        INSERT INTO user_management_registry (user_id, is_custom_managed)
        VALUES ($1, TRUE)
        ON CONFLICT (user_id) DO NOTHING
      `, [userId]);

      // Delete existing permissions then insert new ones
      await query(`DELETE FROM user_sidebar_permissions WHERE user_id = $1`, [userId]);

      if (Array.isArray(modules) && modules.length > 0) {
        for (const mod of modules) {
          if (mod && typeof mod === 'string') {
            await query(`
              INSERT INTO user_sidebar_permissions (user_id, module_name)
              VALUES ($1, $2)
              ON CONFLICT (user_id, module_name) DO NOTHING
            `, [userId, mod]);
          }
        }
      }

      // Handle projects if provided
      const { projects } = req.body as { projects?: string[] };
      if (projects !== undefined) {
        await query(`DELETE FROM user_project_permissions WHERE user_id = $1`, [userId]);
        if (Array.isArray(projects) && projects.length > 0) {
          for (const pid of projects) {
            if (pid && typeof pid === 'string') {
              await query(`
                INSERT INTO user_project_permissions (user_id, project_id)
                VALUES ($1, $2)
                ON CONFLICT (user_id, project_id) DO NOTHING
              `, [userId, pid]);
            }
          }
        }
      }

      res.json({ message: 'Permissions saved successfully' });
    } catch (err) {
      console.error('/api/admin/dynamic-access/assign error:', err);
      res.status(500).json({ message: 'Failed to save permissions' });
    }
  });

  /**
   * GET /api/my-permissions
   * Returns the current logged-in user's custom module list (if custom managed)
   * Returns { isCustomManaged: false } if user is not under custom management
   */
  app.get('/api/my-permissions', authMiddleware, async (req: Request, res: Response) => {
    try {
      if (!req.user) {
        res.status(401).json({ message: 'Unauthorized' });
        return;
      }
      const userId = req.user.id;
      const registry = await query(`SELECT id FROM user_management_registry WHERE user_id = $1`, [userId]);
      if (registry.rows.length === 0) {
        const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];
        const projectsRes = privilegedRoles.includes(req.user.role)
          ? await query(`SELECT id as project_id FROM boq_projects`)
          : await query(`SELECT project_id FROM user_project_permissions WHERE user_id = $1`, [userId]);
        const userRes = await query(`SELECT current_project_id FROM users WHERE id = $1`, [userId]);
        res.json({
          isCustomManaged: false,
          modules: [],
          projects: projectsRes.rows.map((r: any) => r.project_id),
          currentProjectId: userRes.rows[0]?.current_project_id || null
        });
        return;
      }
      const perms = await query(`SELECT module_name FROM user_sidebar_permissions WHERE user_id = $1 ORDER BY module_name`, [userId]);
      const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];
      const projectsRes = privilegedRoles.includes(req.user.role)
        ? await query(`SELECT id as project_id FROM boq_projects`)
        : await query(`SELECT project_id FROM user_project_permissions WHERE user_id = $1`, [userId]);
      const userRes = await query(`SELECT current_project_id FROM users WHERE id = $1`, [userId]);

      res.json({
        isCustomManaged: true,
        modules: perms.rows.map((r: any) => r.module_name),
        projects: projectsRes.rows.map((r: any) => r.project_id),
        currentProjectId: userRes.rows[0]?.current_project_id || null
      });
    } catch (err) {
      console.error('/api/my-permissions error:', err);
      res.status(500).json({ message: 'Failed to load permissions' });
    }
  });

  /**
   * POST /api/set-active-project
   * Saves the current active project for the user
   */
  app.post('/api/set-active-project', authMiddleware, async (req: Request, res: Response) => {
    try {
      if (!req.user) return res.status(401).json({ message: 'Unauthorized' });
      const { projectId } = req.body;
      const userId = req.user.id;

      // Verify that the user has permission for this project (unless admin/software_team/purchase_team/pre_sales/product_manager)
      const privilegedRoles = ['admin', 'software_team', 'purchase_team', 'pre_sales', 'product_manager', 'finance_team'];

      if (!privilegedRoles.includes(req.user.role)) {
        const check = await query(`SELECT 1 FROM user_project_permissions WHERE user_id = $1 AND project_id = $2`, [userId, projectId]);
        if (check.rows.length === 0 && projectId !== null) {
          return res.status(403).json({ message: 'No permission for this project' });
        }
      }

      await query(`UPDATE users SET current_project_id = $1 WHERE id = $2`, [projectId, userId]);
      res.json({ message: 'Active project updated', currentProjectId: projectId });
    } catch (err) {
      console.error('/api/set-active-project error:', err);
      res.status(500).json({ message: 'Failed to update active project' });
    }
  });

  // ==================== SITE REPORT ROUTES ====================

  // GET /api/site-reports - List all reports
  app.get("/api/site-reports", authMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await query("SELECT * FROM site_reports ORDER BY report_date DESC");
      res.json({ reports: result.rows });
    } catch (err) {
      console.error("GET /api/site-reports error:", err);
      res.status(500).json({ message: "Failed to fetch site reports" });
    }
  });



  // POST /api/site-reports - Create a new report (shell)
  app.post("/api/site-reports", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { project_id, project_name, report_date, summary, tasks } = req.body;
      const userId = (req as any).user?.id;

      await query("BEGIN");

      const reportResult = await query(
        `INSERT INTO site_reports (project_id, project_name, user_id, report_date, summary, status)
         VALUES ($1, $2, $3, $4, $5, 'draft')
         RETURNING *`,
        [project_id, project_name, userId, report_date || new Date(), summary]
      );
      const report = reportResult.rows[0];

      if (tasks && Array.isArray(tasks)) {
        for (const task of tasks) {
          const taskRes = await query(
            `INSERT INTO site_report_tasks (site_report_id, item_type, item_id, item_name, task_description, completion_percentage, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id`,
            [report.id, task.item_type || 'item', task.item_id, task.item_name, task.task_description, task.completion_percentage || 0, task.status || 'In Progress']
          );
          const taskId = taskRes.rows[0].id;

          if (task.labour && Array.isArray(task.labour)) {
            for (const l of task.labour) {
              await query(
                `INSERT INTO site_report_labours (task_id, labour_name, count, in_time, out_time)
                 VALUES ($1, $2, $3, $4, $5)`,
                [taskId, l.labour_name, l.count || 1, l.in_time, l.out_time]
              );
            }
          }

          if (task.issues && Array.isArray(task.issues)) {
            for (const issue of task.issues) {
              await query(
                `INSERT INTO site_report_issues (task_id, description)
                 VALUES ($1, $2)`,
                [taskId, issue.description]
              );
            }
          }

          if (task.materials && Array.isArray(task.materials)) {
            for (const mat of task.materials) {
              await query(
                `INSERT INTO site_report_materials (task_id, material_name, quantity, unit)
                 VALUES ($1, $2, $3, $4)`,
                [taskId, mat.material_name || '', mat.quantity || 1, mat.unit || '']
              );
            }
          }

          if (task.media && Array.isArray(task.media)) {
            for (const m of task.media) {
              const fileUrl = m.file_url || m.url || m.fileUrl;
              const fileType = m.file_type || m.type || 'image/jpeg';
              const fileName = m.file_name || m.name || 'image';

              if (fileUrl) {
                await query(
                  `INSERT INTO site_report_media (task_id, file_url, file_type, file_name)
                   VALUES ($1, $2, $3, $4)`,
                  [taskId, fileUrl, fileType, fileName]
                );
              }
            }
          }
        }
      }

      await query("COMMIT");
      res.status(201).json({ report });
    } catch (err) {
      await query("ROLLBACK");
      console.error("POST /api/site-reports error:", err);
      res.status(500).json({ message: "Failed to create site report" });
    }
  });

  // GET /api/site-reports/:id - Get report details with tasks
  app.get("/api/site-reports/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      console.log(`[DEBUG] Fetching report details for ID: ${id}`);

      const reportRes = await query("SELECT * FROM site_reports WHERE id = $1", [id]);
      if (reportRes.rows.length === 0) {
        console.log(`[DEBUG] Report ${id} not found`);
        return res.status(404).json({ message: "Report not found" });
      }
      const report = reportRes.rows[0];

      const tasksRes = await query("SELECT * FROM site_report_tasks WHERE site_report_id = $1", [id]);
      const tasks = tasksRes.rows.map((t: any) => ({
        ...t,
        itemName: t.item_name,
        taskDescription: t.task_description,
        completionPercentage: t.completion_percentage
      }));
      console.log(`[DEBUG] Found ${tasks.length} tasks for report ${id}`);

      for (const task of tasks) {
        const labourRes = await query("SELECT * FROM site_report_labours WHERE task_id = $1", [task.id]);
        task.labour = labourRes.rows.map((l: any) => ({
          ...l,
          labourName: l.labour_name,
          inTime: l.in_time,
          outTime: l.out_time
        }));

        const mediaRes = await query("SELECT * FROM site_report_media WHERE task_id = $1", [task.id]);
        task.media = mediaRes.rows.map((m: any) => ({
          ...m,
          fileUrl: m.file_url,
          fileType: m.file_type,
          fileName: m.file_name
        }));

        const issuesRes = await query("SELECT * FROM site_report_issues WHERE task_id = $1", [task.id]);
        task.issues = issuesRes.rows;

        const materialsRes = await query("SELECT * FROM site_report_materials WHERE task_id = $1", [task.id]);
        task.materials = materialsRes.rows.map((m: any) => ({
          ...m,
          materialName: m.material_name,
        }));

        console.log(`[DEBUG] Task ${task.id} has ${task.labour.length} labour entries, ${task.issues.length} issues, and ${task.materials.length} materials`);
      }

      report.tasks = tasks;
      res.json({ report });
    } catch (err) {
      console.error("GET /api/site-reports/:id error:", err);
      res.status(500).json({ message: "Failed to fetch report details" });
    }
  });

  // POST /api/site-reports/:id/tasks - Add a task to a report
  app.post("/api/site-reports/:id/tasks", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { item_type, item_id, item_name, task_description, completion_percentage, status } = req.body;

      const result = await query(
        `INSERT INTO site_report_tasks (site_report_id, item_type, item_id, item_name, task_description, completion_percentage, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [id, item_type, item_id, item_name, task_description, completion_percentage || 0, status || 'In Progress']
      );

      res.status(201).json({ task: result.rows[0] });
    } catch (err) {
      console.error("POST /api/site-reports/tasks error:", err);
      res.status(500).json({ message: "Failed to add task to site report" });
    }
  });

  // POST /api/site-report-tasks/:id/labour - Add labour to a task
  app.post("/api/site-report-tasks/:id/labour", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { labour_name, count, in_time, out_time } = req.body;

      const result = await query(
        `INSERT INTO site_report_labours (task_id, labour_name, count, in_time, out_time)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [id, labour_name, count || 1, in_time, out_time]
      );

      res.status(201).json({ labour: result.rows[0] });
    } catch (err) {
      console.error("POST /api/site-report-tasks/:id/labour error:", err);
      res.status(500).json({ message: "Failed to add labour entry" });
    }
  });

  // POST /api/site-report-tasks/:id/media - Add media to a task
  app.post("/api/site-report-tasks/:id/media", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { file_url, file_type, file_name } = req.body;

      const result = await query(
        `INSERT INTO site_report_media (task_id, file_url, file_type, file_name)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [id, file_url, file_type, file_name]
      );

      res.status(201).json({ media: result.rows[0] });
    } catch (err) {
      console.error("POST /api/site-report-tasks/:id/media error:", err);
      res.status(500).json({ message: "Failed to add media entry" });
    }
  });

  // POST /api/site-report-tasks/:id/issues - Add issue to a task
  app.post("/api/site-report-tasks/:id/issues", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { description } = req.body;

      const result = await query(
        `INSERT INTO site_report_issues (task_id, description)
         VALUES ($1, $2)
         RETURNING *`,
        [id, description]
      );

      res.status(201).json({ issue: result.rows[0] });
    } catch (err) {
      console.error("POST /api/site-report-tasks/:id/issues error:", err);
      res.status(500).json({ message: "Failed to add issue entry" });
    }
  });

  // --- EMAIL GROUP ROUTES ---

  // GET /api/email-groups - List groups
  app.get("/api/email-groups", authMiddleware, async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      const result = await query("SELECT * FROM email_groups WHERE user_id = $1", [userId]);
      const groups = result.rows;

      for (const group of groups) {
        const membersRes = await query("SELECT * FROM email_group_members WHERE group_id = $1", [group.id]);
        group.members = membersRes.rows;
      }

      res.json({ groups });
    } catch (err) {
      console.error("GET /api/email-groups error:", err);
      res.status(500).json({ message: "Failed to fetch email groups" });
    }
  });

  // POST /api/email-groups - Create group
  app.post("/api/email-groups", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { name, members, isClientGroup } = req.body;
      const userId = (req as any).user?.id;

      await query("BEGIN");

      let groupRes;
      try {
        groupRes = await query(
          "INSERT INTO email_groups (name, user_id, is_client_group) VALUES ($1, $2, $3) RETURNING *",
          [name, userId, isClientGroup || false]
        );
      } catch (insertErr: any) {
        // If is_client_group column is not present in old schema, fallback to legacy insert.
        if (insertErr.code === '42703' || /column .* does not exist/i.test(insertErr.message)) {
          groupRes = await query(
            "INSERT INTO email_groups (name, user_id) VALUES ($1, $2) RETURNING *",
            [name, userId]
          );
        } else {
          throw insertErr;
        }
      }
      const group = groupRes.rows[0];

      if (members && Array.isArray(members)) {
        for (const email of members) {
          await query("INSERT INTO email_group_members (group_id, email) VALUES ($1, $2)", [group.id, email]);
        }
      }

      await query("COMMIT");
      res.status(201).json({ group });
    } catch (err) {
      await query("ROLLBACK");
      console.error("POST /api/email-groups error:", err);
      res.status(500).json({ message: "Failed to create email group" });
    }
  });

  // DELETE /api/email-groups/:id - Delete group
  app.delete("/api/email-groups/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      await query("DELETE FROM email_groups WHERE id = $1", [id]);
      res.json({ message: "Email group deleted" });
    } catch (err) {
      console.error("DELETE /api/email-groups error:", err);
      res.status(500).json({ message: "Failed to delete email group" });
    }
  });

  // PATCH /api/site-reports/:id - Update report status
  app.patch("/api/site-reports/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, summary } = req.body;

      const updateFields: string[] = [];
      const values: any[] = [];
      let paramCount = 1;

      if (status !== undefined) {
        updateFields.push(`status = $${paramCount++}`);
        values.push(status);
      }
      if (summary !== undefined) {
        updateFields.push(`summary = $${paramCount++}`);
        values.push(summary);
      }

      if (updateFields.length === 0) {
        return res.status(400).json({ message: "No fields to update" });
      }

      values.push(id);
      await query(
        `UPDATE site_reports SET ${updateFields.join(", ")}, updated_at = NOW() WHERE id = $${paramCount}`,
        values
      );

      res.json({ message: "Site report updated" });
    } catch (err) {
      console.error("PATCH /api/site-reports/:id error:", err);
      res.status(500).json({ message: "Failed to update site report" });
    }
  });

  // DELETE /api/site-reports/:id - Delete report
  app.delete("/api/site-reports/:id", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      // All related tasks, labour, etc. will be deleted via ON DELETE CASCADE in schema
      await query("DELETE FROM site_reports WHERE id = $1", [id]);
      res.json({ message: "Site report deleted" });
    } catch (err) {
      console.error("DELETE /api/site-reports/:id error:", err);
      res.status(500).json({ message: "Failed to delete site report" });
    }
  });

  // POST /api/site-reports/:id/send-email - Send report to an email group
  app.post("/api/site-reports/:id/send-email", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { email_group_id, additional_emails, is_client_group } = req.body;

      // Fetch report and tasks (same logic as GET /api/site-reports/:id)
      const reportRes = await query("SELECT * FROM site_reports WHERE id = $1", [id]);
      if (reportRes.rows.length === 0) return res.status(404).json({ message: "Report not found" });
      const report = reportRes.rows[0];

      const tasksRes = await query("SELECT * FROM site_report_tasks WHERE site_report_id = $1", [id]);
      const tasks = tasksRes.rows;

      for (const task of tasks) {
        const labourRes = await query("SELECT * FROM site_report_labours WHERE task_id = $1", [task.id]);
        task.labour = labourRes.rows;
        const mediaRes = await query("SELECT * FROM site_report_media WHERE task_id = $1", [task.id]);
        task.media = mediaRes.rows;
        const issuesRes = await query("SELECT * FROM site_report_issues WHERE task_id = $1", [task.id]);
        task.issues = issuesRes.rows;

        const materialsRes = await query("SELECT * FROM site_report_materials WHERE task_id = $1", [task.id]);
        task.materials = materialsRes.rows;
      }

      // Determine if it's a client group (simplified template)
      let isClientGroup = false;

      // 1. Check if explicitly passed in request body (e.g. for single email to client)
      if (is_client_group === true || is_client_group === 'true') {
        isClientGroup = true;
      }

      // 2. Collect recipient emails from group
      let recipients: string[] = [];
      if (email_group_id) {
        // If not already determined true from body, check the group's setting in DB
        if (!isClientGroup) {
          try {
            const groupRes = await query("SELECT is_client_group FROM email_groups WHERE id = $1", [email_group_id]);
            if (groupRes.rows.length > 0) {
              isClientGroup = !!groupRes.rows[0].is_client_group;
            }
          } catch (groupErr: any) {
            // Fallback for deployments where schema isn't migrated yet.
            if (groupErr.code === '42703' || /column .* does not exist/i.test(groupErr.message)) {
              isClientGroup = false;
            } else {
              throw groupErr;
            }
          }
        }

        const membersRes = await query("SELECT email FROM email_group_members WHERE group_id = $1", [email_group_id]);
        recipients = membersRes.rows.map(r => r.email);
      }
      if (additional_emails && Array.isArray(additional_emails)) {
        recipients = [...new Set([...recipients, ...additional_emails])];
      }

      if (recipients.length === 0) {
        return res.status(400).json({ message: "No recipients specified" });
      }

      // Send email
      console.log("[EMAIL_DEBUG] recipients:", recipients);
      console.log("[EMAIL_DEBUG] is_client_group from body:", is_client_group);
      console.log("[EMAIL_DEBUG] final isClientGroup flag:", isClientGroup);
      console.log("[EMAIL_DEBUG] reportId:", id);

      await sendSiteReportEmail(recipients, report, tasks, isClientGroup);

      // Update report status to submitted if it was draft
      if (report.status === 'draft') {
        await query("UPDATE site_reports SET status = 'submitted', updated_at = NOW() WHERE id = $1", [id]);
      }

      res.json({ message: "Report sent successfully", recipients });
    } catch (err: any) {
      await query("ROLLBACK");
      console.error("POST /api/site-reports/:id/send-email error:", err);
      res.status(500).json({ message: "Failed to send report email", error: err.message || String(err) });
    }
  });
  // ==================== DEDICATED PROPOSAL ROUTES ====================

  // POST /api/sketch-plans/:id/load-to-proposal - Load assigned items to proposal
  app.post("/api/sketch-plans/:id/load-to-proposal", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.id;
      const userRole = (req as any).user?.role;

      if (userRole !== 'supplier' && userRole !== 'admin' && userRole !== 'software_team') {
        return res.status(403).json({ message: "Only vendors or admins can load items to proposal" });
      }

      const planRes = await query("SELECT * FROM sketch_plans WHERE id = $1", [id]);
      if (planRes.rows.length === 0) return res.status(404).json({ message: "Plan not found" });
      const plan = planRes.rows[0];

      if (!plan.project_id) {
        return res.status(400).json({ message: "This sketch plan is not linked to any project" });
      }

      let itemsQuery = "SELECT * FROM sketch_plan_items WHERE plan_id = $1";
      const queryParams: any[] = [id];
      let shopName = "All Vendors";
      let shopId = null;

      const shopRes = await query("SELECT id, name FROM shops WHERE owner_id::text = $1::text LIMIT 1", [userId]);
      if (userRole === 'supplier') {
        if (shopRes.rows.length === 0) {
          return res.status(400).json({ message: "No shop associated with your account" });
        }
        shopId = shopRes.rows[0].id;
        shopName = shopRes.rows[0].name || "Vendor";
        // Use case-insensitive matching for vendor name and explicit text casting for IDs
        itemsQuery += " AND (assigned_vendor_id::text = $2::text OR LOWER(vendor_name) = LOWER($3) OR assigned_vendor_id = $4)";
        queryParams.push(shopId);
        queryParams.push(shopName);
        queryParams.push(userId);
      } else if (userRole !== 'admin' && userRole !== 'software_team') {
        return res.status(403).json({ message: "Only vendors or admins can load items to proposal" });
      }

      const itemsRes = await query(itemsQuery, queryParams);
      const items = itemsRes.rows;

      if (items.length === 0) {
        return res.status(400).json({ message: "No items assigned to you in this plan" });
      }

      await query("BEGIN");
      try {
        const vendorIdToUse = shopId || userId;
        console.log(`[LoadToProposal] User: ${userId}, Role: ${userRole}, ShopId: ${shopId}, ShopName: ${shopName}`);
        console.log(`[LoadToProposal] Items found: ${items.length}`);

        const projectRes = await query("SELECT * FROM boq_projects WHERE id = $1", [plan.project_id]);
        const project = projectRes.rows[0];
        if (!project) throw new Error(`Associated project (${plan.project_id}) not found`);

        const versionRes = await query(
          "SELECT COALESCE(MAX(version_number), 0) as last_version FROM proposals WHERE project_id = $1 AND vendor_id::text = $2::text",
          [plan.project_id, vendorIdToUse]
        );
        const nextVersionNum = (versionRes.rows[0].last_version || 0) + 1;

        const proposalCreateRes = await query(
          `INSERT INTO proposals (
            project_id, project_name, vendor_id, vendor_name, version_number, status
          ) VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING id`,
          [plan.project_id, project.name, vendorIdToUse, shopName, nextVersionNum]
        );
        const newProposalId = proposalCreateRes.rows[0].id;

        // For vendor-specific rates, look up the material by (template_id, shop_id).
        // If no record exists for this vendor, rate stays 0 (vendor must enter it).
        // CRITICAL: Never copy another vendor's rate into the proposal.
        for (const item of items) {
          let templateId = item.material_id ? item.material_id.toString() : null;
          const qty = parseFloat(item.qty || item.quantity) || 0;
          let rate = 0;
          let matchedUnit = item.unit || null;

          // Try lookup by template_id + shop_id (vendor-specific pricing)
          if (templateId && vendorIdToUse) {
            const vendorMat = await query(
              `SELECT id, rate, unit FROM materials WHERE template_id::text = $1 AND shop_id::text = $2 LIMIT 1`,
              [templateId, vendorIdToUse]
            );
            if (vendorMat.rows.length > 0) {
              rate = parseFloat(vendorMat.rows[0].rate) || 0;
              if (!matchedUnit) matchedUnit = vendorMat.rows[0].unit;
            }
          }

          // Fallback: if material_id is actually a material.id (legacy), look up template_id
          if (rate === 0 && templateId && vendorIdToUse) {
            const mat = await query(
              `SELECT template_id, rate, unit FROM materials WHERE id::text = $1 LIMIT 1`,
              [templateId]
            );
            if (mat.rows.length > 0 && mat.rows[0].template_id) {
              const tplId = mat.rows[0].template_id.toString();
              const vendorMat = await query(
                `SELECT rate, unit FROM materials WHERE template_id::text = $1 AND shop_id::text = $2 LIMIT 1`,
                [tplId, vendorIdToUse]
              );
              if (vendorMat.rows.length > 0) {
                rate = parseFloat(vendorMat.rows[0].rate) || 0;
                templateId = tplId; // Normalize to template_id
                if (!matchedUnit) matchedUnit = vendorMat.rows[0].unit;
              } else if (mat.rows[0].shop_id && mat.rows[0].shop_id.toString() === vendorIdToUse.toString()) {
                // The material was directly the vendor's own material
                rate = parseFloat(mat.rows[0].rate) || 0;
                if (!matchedUnit) matchedUnit = mat.rows[0].unit;
              }
            }
          }

          // Final: rate stays 0 if no vendor-specific rate found.
          // The vendor will fill it in on the Proposal page.

          await query(
            `INSERT INTO proposal_items (
              proposal_id, material_id, template_id, item_name, qty, unit, rate, amount
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              newProposalId,
              templateId,
              templateId, // store both - material_id holds template_id for compatibility
              item.item_name || "Untitled Item",
              qty,
              matchedUnit || item.unit || "unit",
              rate,
              qty * rate
            ]
          );
        }

        await query("COMMIT");
        res.json({
          success: true,
          message: `Proposal version ${nextVersionNum} for ${shopName} created`,
          versionId: newProposalId,
          projectId: plan.project_id
        });
      } catch (err: any) {
        await query("ROLLBACK");
        console.error("[LoadToProposal] Internal error:", err);
        res.status(500).json({ message: `Database error: ${err.message}` });
      }
    } catch (err: any) {
      console.error("[LoadToProposal] Outer error:", err);
      res.status(500).json({ message: err.message || "Failed to load items to proposal" });
    }
  });

  // GET /api/proposals - Fetch proposals (Vendor sees own, Admin sees all)
  app.get("/api/proposals", authMiddleware, async (req: Request, res: Response) => {
    try {
      const userRole = (req as any).user?.role;
      const userId = (req as any).user?.id;
      const { projectId } = req.query;

      let q = "SELECT * FROM proposals";
      const params: any[] = [];

      if (userRole === 'supplier') {
        const shopRes = await query("SELECT id FROM shops WHERE owner_id::text = $1::text LIMIT 1", [userId]);
        if (shopRes.rows.length > 0) {
          q += " WHERE vendor_id = $1";
          params.push(shopRes.rows[0].id);
        } else {
          q += " WHERE vendor_id = 'NONE'";
        }

        if (projectId) {
          q += ` AND project_id = $${params.length + 1}`;
          params.push(projectId);
        }
      } else {
        // Admin
        if (projectId) {
          q += " WHERE project_id = $1";
          params.push(projectId);
        }
      }

      q += " ORDER BY created_at DESC";
      const result = await query(q, params);
      res.json(result.rows);
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Failed to fetch proposals" });
    }
  });

  // GET /api/proposals/:id/items - Fetch items for a proposal
  app.get("/api/proposals/:id/items", authMiddleware, async (req: Request, res: Response) => {
    try {
      const result = await query("SELECT * FROM proposal_items WHERE proposal_id = $1 ORDER BY created_at ASC", [req.params.id]);
      res.json(result.rows);
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Failed to fetch proposal items" });
    }
  });

  // POST /api/proposals/:id/submit - Vendor submits proposal
  app.post("/api/proposals/:id/submit", authMiddleware, async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      const { items } = req.body;

      // Get proposal to check vendor
      const proposalResult = await query(
        "SELECT vendor_id FROM proposals WHERE id = $1",
        [req.params.id]
      );

      if (proposalResult.rows.length === 0) {
        return res.status(404).json({ message: "Proposal not found" });
      }

      const vendorId = proposalResult.rows[0].vendor_id;

      await query("BEGIN");

      try {
        // 1. First apply any rate updates from the frontend
        if (items && Array.isArray(items)) {
          for (const it of items) {
            if (it.rate !== undefined && it.rate !== null && it.rate >= 0) {
              // Update proposal item with rate
              await query(
                "UPDATE proposal_items SET rate = $1, amount = $2 WHERE id = $3",
                [it.rate, it.amount, it.id]
              );
            }
          }
        }

        // 2. Fetch all items in the proposal to verify if any need approval
        // This ensures items added directly (without edits) are also checked
        const allItemsResult = await query(
          "SELECT id, material_id, template_id, item_name, unit, rate FROM proposal_items WHERE proposal_id = $1",
          [req.params.id]
        );

        for (const itemRow of allItemsResult.rows) {
          const itemRate = parseFloat(itemRow.rate);
          if (!isNaN(itemRate) && itemRate > 0) {
            let resolvedTemplateId: string | null = null;
            // Strategy 1: template_id directly exists in material_templates
            if (itemRow.template_id) {
              const check = await query(
                "SELECT id FROM material_templates WHERE id::text = $1::text",
                [itemRow.template_id]
              );
              if (check.rows.length > 0) {
                resolvedTemplateId = check.rows[0].id;
              }
            }
            // Strategy 2: template_id is actually a materials.id — resolve its real template_id
            if (!resolvedTemplateId && itemRow.template_id) {
              const m = await query(
                "SELECT template_id FROM materials WHERE id::text = $1::text LIMIT 1",
                [itemRow.template_id]
              );
              if (m.rows.length > 0 && m.rows[0].template_id) {
                const t = await query(
                  "SELECT id FROM material_templates WHERE id::text = $1::text",
                  [m.rows[0].template_id]
                );
                if (t.rows.length > 0) resolvedTemplateId = t.rows[0].id;
              }
            }
            // Strategy 3: material_id is directly a material_templates.id
            if (!resolvedTemplateId && itemRow.material_id) {
              const check = await query(
                "SELECT id FROM material_templates WHERE id::text = $1::text",
                [itemRow.material_id]
              );
              if (check.rows.length > 0) resolvedTemplateId = check.rows[0].id;
            }
            // Strategy 4: material_id is a materials.id — resolve its real template_id
            if (!resolvedTemplateId && itemRow.material_id) {
              const m = await query(
                "SELECT template_id FROM materials WHERE id::text = $1::text LIMIT 1",
                [itemRow.material_id]
              );
              if (m.rows.length > 0 && m.rows[0].template_id) {
                const t = await query(
                  "SELECT id FROM material_templates WHERE id::text = $1::text",
                  [m.rows[0].template_id]
                );
                if (t.rows.length > 0) resolvedTemplateId = t.rows[0].id;
              }
            }
            // If no strategy worked, skip this item
            if (!resolvedTemplateId) {
              console.warn(`Could not resolve template_id for item "${itemRow.item_name}". Skipping.`);
              continue;
            }
            // Check if THIS vendor already owns this template in their shop
            const existingMaterial = await query(
              "SELECT id FROM materials WHERE template_id::text = $1::text AND shop_id::text = $2::text",
              [resolvedTemplateId, vendorId]
            );
            if (existingMaterial.rows.length > 0) {
              // Item belongs to vendor — skip, no approval needed
              continue;
            }
            // Vendor does NOT own this material — UPSERT into proposal_material_submissions
            const existingSubmission = await query(
              "SELECT id FROM proposal_material_submissions \n               WHERE proposal_id = $1 AND template_id::text = $2::text AND shop_id::text = $3::text",
              [req.params.id, resolvedTemplateId, vendorId]
            );
            if (existingSubmission.rows.length === 0) {
              // INSERT new record
              await query(
                `INSERT INTO proposal_material_submissions \n                 (id, proposal_id, template_id, shop_id, rate, unit, status, submitted_at, updated_at)\n                 VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW(), NOW())`,
                [randomUUID(), req.params.id, resolvedTemplateId, vendorId, itemRate, itemRow.unit]
              );
            } else {
              // UPDATE existing record
              await query(
                `UPDATE proposal_material_submissions \n                 SET rate = $1, unit = $2, status = 'pending', updated_at = NOW() \n                 WHERE id = $3`,
                [itemRate, itemRow.unit, existingSubmission.rows[0].id]
              );
            }
          }
        }

        const result = await query(
          "UPDATE proposals SET status = 'submitted', updated_at = NOW() WHERE id = $1 RETURNING *",
          [req.params.id]
        );

        await query("COMMIT");
        res.json(result.rows[0]);
      } catch (innerErr) {
        await query("ROLLBACK");
        throw innerErr;
      }
    } catch (err) {
      await query("ROLLBACK");
      console.error(err);
      res.status(500).json({ message: "Failed to submit proposal" });
    }
  });

  // POST /api/proposals/:id/approve - Admin approves proposal
  app.post("/api/proposals/:id/approve", authMiddleware, requireRole('admin', 'software_team'), async (req: Request, res: Response) => {
    try {
      const result = await query(
        "UPDATE proposals SET status = 'approved', updated_at = NOW() WHERE id = $1 RETURNING *",
        [req.params.id]
      );
      const proposal = result.rows[0];

      try {
        const vendorRes = await query(`
          SELECT u.email, u.display_name 
          FROM users u 
          JOIN shops s ON u.id = s.owner_id 
          WHERE s.id = $1
        `, [proposal.vendor_id]);

        if (vendorRes.rows.length > 0 && vendorRes.rows[0].email) {
          await sendProposalStatusEmail(
            vendorRes.rows[0].email,
            vendorRes.rows[0].display_name || 'Vendor',
            proposal.project_name || 'Project',
            proposal.version_number,
            'approved'
          );
        }
      } catch (e) {
        console.error("Failed to send approval email", e);
      }

      res.json(proposal);
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Failed to approve proposal" });
    }
  });

  // POST /api/proposals/:id/reject - Admin rejects proposal
  app.post("/api/proposals/:id/reject", authMiddleware, requireRole('admin', 'software_team'), async (req: Request, res: Response) => {
    try {
      const { reason } = req.body;
      const result = await query(
        "UPDATE proposals SET status = 'rejected', rejection_reason = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
        [reason || 'No reason specified', req.params.id]
      );
      const proposal = result.rows[0];

      try {
        const vendorRes = await query(`
          SELECT u.email, u.display_name 
          FROM users u 
          JOIN shops s ON u.id = s.owner_id 
          WHERE s.id = $1
        `, [proposal.vendor_id]);

        if (vendorRes.rows.length > 0 && vendorRes.rows[0].email) {
          await sendProposalStatusEmail(
            vendorRes.rows[0].email,
            vendorRes.rows[0].display_name || 'Vendor',
            proposal.project_name || 'Project',
            proposal.version_number,
            'rejected',
            proposal.rejection_reason
          );
        }
      } catch (e) {
        console.error("Failed to send rejection email", e);
      }

      res.json(proposal);
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Failed to reject proposal" });
    }
  });

  // GET /api/boq-analysis/comparison - Fetch last 3 approved BOQ projects for comparison
  app.get("/api/boq-analysis/comparison", authMiddleware, async (_req: Request, res: Response) => {
    try {
      // 1. Fetch last 3 projects with approved BOQ versions
      const projectsResult = await query(`
        SELECT p.id as project_id, p.name as project_name, v.id as version_id, v.updated_at as completed_date, v.project_value as final_total
        FROM boq_projects p
        JOIN boq_versions v ON p.id = v.project_id
        WHERE v.type = 'boq' AND v.status = 'approved'
        ORDER BY v.updated_at DESC
        LIMIT 3
      `);

      if (projectsResult.rows.length === 0) {
        return res.json({ projects: [] });
      }

      const comparisonData = [];

      for (const proj of projectsResult.rows) {
        // 2. Fetch items for each version
        const itemsResult = await query(
          "SELECT table_data FROM boq_items WHERE version_id = $1",
          [proj.version_id]
        );

        let overrideTotal = 0;
        let overrideRateTotal = 0;
        let supplyRateTotal = 0;
        let supplyAmountTotal = 0;
        let labourRateTotal = 0;
        let labourAmountTotal = 0;

        for (const itemRow of itemsResult.rows) {
          let td = itemRow.table_data;
          if (typeof td === 'string') {
            try { td = JSON.parse(td); } catch (e) { continue; }
          }

          const step11 = Array.isArray(td.step11_items) ? td.step11_items : [];

          const finalizeQty = td.finalize_qty !== undefined && td.finalize_qty !== null ? parseFloat(td.finalize_qty) : null;
          const finalizeOverrideRateInput = td.finalize_override_rate !== undefined && td.finalize_override_rate !== null ? parseFloat(td.finalize_override_rate) : null;
          const finalizeOverrideType = td.finalize_override_type || 'value'; // Default to 'value' for backward compatibility

          for (const it of step11) {
            const qty = finalizeQty !== null ? finalizeQty : (parseFloat(it.qty) || 0);
            const supplyRate = parseFloat(it.supply_rate || it.rate || 0);
            const installRate = parseFloat(it.install_rate || 0);
            const systemTotal = qty * (supplyRate + installRate);

            supplyRateTotal += supplyRate;
            supplyAmountTotal += qty * supplyRate;
            labourRateTotal += installRate;
            labourAmountTotal += qty * installRate;

            // Calculate effective override rate based on type
            if (finalizeOverrideRateInput !== null) {
              let effectiveOverrideRate = 0;
              if (finalizeOverrideType === 'percentage') {
                // Override rate is a percentage - compute effective rate
                effectiveOverrideRate = systemTotal * finalizeOverrideRateInput / 100 / qty;
              } else {
                // Override rate is a direct value
                effectiveOverrideRate = finalizeOverrideRateInput;
              }

              overrideRateTotal += effectiveOverrideRate;
              overrideTotal += effectiveOverrideRate * qty;
            } else {
              overrideTotal += systemTotal;
            }
          }
        }

        comparisonData.push({
          projectName: proj.project_name,
          overrideTotal,
          overrideRateTotal,
          supplyRateTotal,
          supplyAmountTotal,
          labourRateTotal,
          labourAmountTotal,
          finalTotal: parseFloat(proj.final_total || "0"),
          completedDate: proj.completed_date
        });
      }

      res.json({ projects: comparisonData });
    } catch (err) {
      console.error("GET /api/boq-analysis/comparison error", err);
      res.status(500).json({ message: "Failed to fetch comparison data" });
    }
  });

  // GET /api/historical-rates - Fetch historical Supply and Labour rates for a specific product
  app.get("/api/historical-rates", authMiddleware, async (req: Request, res: Response) => {
    try {
      const { productId, type } = req.query;
      if (!productId) {
        return res.status(400).json({ message: "productId is required" });
      }

      console.log(`[DEBUG] Fetching historical rates for productId: ${productId}, type: ${type}`);

      // Fetch last 100 projects where this product was used
      // We look in table_data JSON for product_id or material_id
      const result = await query(`
        SELECT 
          p.name as project_name, 
          v.updated_at as date, 
          v.status as version_status,
          bi.table_data
        FROM boq_items bi
        JOIN boq_versions v ON bi.version_id = v.id
        JOIN boq_projects p ON v.project_id = p.id
        WHERE v.type = 'boq'
          AND v.status = 'approved'
          AND (bi.table_data->>'product_id' = $1 OR bi.table_data->>'material_id' = $1)
        ORDER BY v.updated_at DESC
        LIMIT 100
      `, [productId]);

      console.log(`[DEBUG] Found ${result.rows.length} projects for this product`);

      const history = result.rows.map(row => {
        let td = row.table_data;
        if (typeof td === 'string') {
          try { td = JSON.parse(td); } catch (e) { td = {}; }
        }

        const cols = td.finalize_columns || [];
        const vals = td.finalize_column_values?.['0'] || {};

        let supplyRate = null;
        let labourRate = null;

        // Requirement: Fetch EXACT stored values from custom columns
        // STRICT filtering to prevent mixing supply and labour data
        cols.forEach((col: any) => {
          const colName = typeof col === 'string' ? col : col.name;
          const lower = colName.toLowerCase();
          const val = vals[colName];

          if (val !== undefined && val !== null && val !== "") {
            const parsedVal = typeof val === 'string' ? parseFloat(val.replace(/[^\d.]/g, '')) : parseFloat(val);
            if (isNaN(parsedVal) || parsedVal <= 0) return;

            // Supply Rate match: Must have 'supply' and 'rate', but NO 'labour', 'labor', 'install', or 'override'
            if (lower.includes("supply") && lower.includes("rate") &&
              !lower.includes("labour") && !lower.includes("labor") && !lower.includes("install") && !lower.includes("override")) {
              supplyRate = parsedVal;
            }
            // Labour/Install Rate match: Must have 'labour'/'labor'/'install' and 'rate', but NO 'supply' or 'override'
            else if ((lower.includes("labour") || lower.includes("labor") || lower.includes("install")) &&
              lower.includes("rate") && !lower.includes("supply") && !lower.includes("override")) {
              labourRate = parsedVal;
            }
          }
        });

        // Filter based on requested type if provided
        if (type === 'supply' && supplyRate === null) return null;
        if (type === 'labour' && labourRate === null) return null;
        if (!type && supplyRate === null && labourRate === null) return null;

        return {
          projectName: row.project_name,
          date: row.date,
          versionStatus: row.version_status,
          supplyRate,
          labourRate,
          qty: td.finalize_qty || null,
          total: td.finalize_override_total || null
        };
      }).filter(Boolean).slice(0, 5); // Limit to latest 5 entries

      console.log(`[DEBUG] Returning ${history.length} historical entries after filtering`);
      res.json({ history });
    } catch (err) {
      console.error("GET /api/historical-rates error", err);
      res.status(500).json({ message: "Failed to fetch historical rates" });
    }
  });

  // ==================== PROPOSAL MATERIAL SUBMISSIONS ====================

  // GET /api/proposal-material-submissions-pending-approval - List pending proposal material submissions
  app.get(
    "/api/proposal-material-submissions-pending-approval",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (_req: Request, res: Response) => {
      try {
        const result = await query(`
          SELECT 
            pms.id,
            pms.proposal_id,
            pms.template_id,
            pms.shop_id,
            pms.rate,
            pms.unit,
            pms.status,
            pms.submitted_at,
            mt.name as template_name,
            mt.code as template_code,
            mt.category as template_category,
            s.name as shop_name,
            p.project_id,
            bp.name as project_name,
            u.email as submitted_by_email,
            u.full_name as submitted_by_name
          FROM proposal_material_submissions pms
          LEFT JOIN material_templates mt ON pms.template_id = mt.id
          LEFT JOIN shops s ON pms.shop_id = s.id
          LEFT JOIN proposals p ON pms.proposal_id = p.id
          LEFT JOIN boq_projects bp ON p.project_id = bp.id
          LEFT JOIN public.users u ON s.owner_id::text = u.id
          WHERE pms.status = 'pending'
          ORDER BY pms.submitted_at DESC
        `);

        const submissions = result.rows.map((row: any) => ({
          id: row.id,
          status: "pending",
          submission: row,
        }));

        res.json({ submissions });
      } catch (err) {
        console.error("GET /api/proposal-material-submissions-pending-approval error:", err);
        res.status(500).json({ message: "Failed to fetch pending proposal material submissions" });
      }
    }
  );

  // POST /api/proposal-material-submissions/:id/approve - Approve proposal material submission
  app.post(
    "/api/proposal-material-submissions/:id/approve",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;

        // Get the submission
        const submissionResult = await query(
          `SELECT * FROM proposal_material_submissions WHERE id = $1`,
          [id]
        );

        if (submissionResult.rows.length === 0) {
          return res.status(404).json({ message: "Submission not found" });
        }

        const submission = submissionResult.rows[0];

        // Get template details
        const templateResult = await query(
          "SELECT * FROM material_templates WHERE id = $1",
          [submission.template_id]
        );

        if (templateResult.rows.length === 0) {
          return res.status(400).json({ message: "Template not found" });
        }

        const template = templateResult.rows[0];

        await query("BEGIN");

        try {
          // Check if material already exists for this template + shop
          const existingMaterial = await query(
            "SELECT id FROM materials WHERE template_id = $1 AND shop_id = $2",
            [submission.template_id, submission.shop_id]
          );

          if (existingMaterial.rows.length > 0) {
            // Update existing material with new rate
            await query(
              "UPDATE materials SET rate = $1, unit = $2, approved = true WHERE template_id = $3 AND shop_id = $4",
              [submission.rate, submission.unit, submission.template_id, submission.shop_id]
            );
          } else {
            // Insert new material
            const materialId = randomUUID();
            await query(
              `INSERT INTO materials (id, name, code, rate, shop_id, unit, category, hsn_code, sac_code, template_id, approved, is_project_pricing)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, false)`,
              [
                materialId,
                template.name,
                template.code,
                submission.rate,
                submission.shop_id,
                submission.unit,
                template.category,
                template.hsn_code,
                template.sac_code,
                submission.template_id,
              ]
            );
          }

          // Update submission status
          const updateResult = await query(
            "UPDATE proposal_material_submissions SET status = 'approved', updated_at = NOW() WHERE id = $1 RETURNING *",
            [id]
          );

          await query("COMMIT");

          res.json({
            message: "Material approved successfully",
            submission: updateResult.rows[0],
          });
        } catch (innerErr) {
          await query("ROLLBACK");
          throw innerErr;
        }
      } catch (err: any) {
        console.error("POST /api/proposal-material-submissions/:id/approve error:", err);
        res.status(500).json({ message: "Failed to approve material submission" });
      }
    }
  );

  // POST /api/proposal-material-submissions/:id/reject - Reject proposal material submission
  app.post(
    "/api/proposal-material-submissions/:id/reject",
    authMiddleware,
    requireRole("admin", "software_team", "purchase_team"),
    async (req: Request, res: Response) => {
      try {
        const { id } = req.params;
        const { reason } = req.body;
        const rejectionReason = reason || "No reason specified";

        const result = await query(
          "UPDATE proposal_material_submissions SET status = 'rejected', rejection_reason = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
          [rejectionReason, id]
        );

        if (result.rows.length === 0) {
          return res.status(404).json({ message: "Submission not found" });
        }

        const submission = result.rows[0];

        // Notify the submitter (shop owner) by email that their material was rejected.
        try {
          const infoResult = await query(
            `SELECT mt.name as template_name, mt.code as template_code,
                    s.name as shop_name,
                    u.email as submitted_by_email,
                    u.full_name as submitted_by_name
             FROM proposal_material_submissions pms
             LEFT JOIN material_templates mt ON pms.template_id = mt.id
             LEFT JOIN shops s ON pms.shop_id = s.id
             LEFT JOIN public.users u ON s.owner_id::text = u.id
             WHERE pms.id = $1`,
            [id],
          );
          const info = infoResult.rows[0];
          if (info?.submitted_by_email) {
            await sendMaterialSubmissionRejectedEmail(info.submitted_by_email, {
              recipientName: info.submitted_by_name,
              materialName: info.template_name || "Material",
              materialCode: info.template_code,
              shopName: info.shop_name,
              rate: submission.rate,
              unit: submission.unit,
              reason: rejectionReason,
            });
          } else {
            console.warn(`[EMAIL] No submitter email found for proposal_material_submission ${id}; skipping rejection notification.`);
          }
        } catch (emailErr) {
          console.error("Failed to send proposal material rejection email", emailErr);
          // Don't fail the request if the email fails to send
        }

        res.json({
          message: "Material submission rejected",
          submission,
        });
      } catch (err: any) {
        console.error("POST /api/proposal-material-submissions/:id/reject error:", err);
        res.status(500).json({ message: "Failed to reject material submission" });
      }
    }
  );

  return httpServer;
}