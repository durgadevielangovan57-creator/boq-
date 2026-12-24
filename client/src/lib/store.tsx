import React, { createContext, useContext, useState, ReactNode, useEffect } from "react";
import { getJSON, postJSON, apiFetch } from "./api";
import { useAuth } from "./auth-context";
import { queryClient } from "./queryClient";

export type Role = "admin" | "supplier" | "user" | "purchase_team" | "software_team" | "pre_sales" | "contractor" | "product_manager" | "site_engineer" | "finance_team" | "client" | "vendor" | null;

export interface User {
  id: string;
  username: string;
  role: Role;
  approved?: string;
  approvalReason?: string;
  fullName?: string;
  mobileNumber?: string;
  department?: string;
  employeeCode?: string;
  companyName?: string;
  gstNumber?: string;
  businessAddress?: string;
  createdAt?: string;
  updatedAt?: string;
  shopId?: string;
  // Legacy fields for backward compatibility
  name?: string;
  email?: string;
}
export interface Shop { id: string; name: string; location?: string; phoneCountryCode?: string; contactNumber?: string; city?: string; state?: string; country?: string; pincode?: string; image?: string; rating?: number; categories?: string[]; gstNo?: string; vendorCategory?: string; ownerId?: string; disabled?: boolean; new_location?: string; terms_and_conditions?: string; vendorEmail?: string; vendor_email?: string; }
export interface Material { id: string; name: string; code: string; rate: number; shopId?: string; unit?: string; category?: string; brandName?: string; modelNumber?: string; subCategory?: string; product?: string; technicalSpecification?: string; dimensions?: string; finish?: string; metalType?: string; image?: string; attributes?: any; masterMaterialId?: string; disabled?: boolean; vendorCategory?: string; taxCodeType?: 'hsn' | 'sac'; taxCodeValue?: string; hsnCode?: string; sacCode?: string; created_at?: string; subcategory?: string; category_name?: string; subcategory_name?: string; vendor_category?: string; tax_code_type?: string; tax_code_value?: string; hsn_code?: string; sac_code?: string; shop_name?: string; shop_id?: string; updated_at?: string; is_project_pricing?: boolean; min_quantity?: number | null; max_quantity?: number | null; template_id?: string | null; technicalspecification?: string; }
export interface Product { id: string; name: string; subcategory?: string; category?: string; subcategory_name?: string; category_name?: string; hsnCode?: string; sacCode?: string; image?: string; created_at?: string; created_by?: string }

interface DataContextType {
  user: User | null;
  login: (u: User) => void;
  logout: () => void;
  shops: Shop[];
  materials: Material[];
  products: Product[];
  approvalRequests?: any[];
  supportMessages?: any[];
  pendingShops?: any[];
  pendingMaterials?: any[];
  materialApprovalRequests?: any[];
  setApprovalRequests: React.Dispatch<React.SetStateAction<any[]>>;
  setMaterialApprovalRequests: React.Dispatch<React.SetStateAction<any[]>>;
  submitShopForApproval?: (shop: Partial<Shop>) => Promise<Shop | null>;
  submitMaterialForApproval?: (mat: Partial<Material>) => Promise<Material | null>;
  addShop: (shop: Partial<Shop>) => Promise<void>;
  addMaterial: (mat: Partial<Material>) => Promise<void>;
  deleteShop: (id: string, action?: 'archive' | 'trash') => Promise<void>;
  deleteMaterial: (id: string, action?: 'archive' | 'trash') => Promise<void>;
  approveShop?: (id: string) => Promise<any>;
  rejectShop?: (id: string, reason?: string | null) => Promise<any>;
  approveMaterial?: (id: string, source?: string) => Promise<any>;
  rejectMaterial?: (id: string, reason?: string | null, source?: string) => Promise<any>;
  addSupportMessage?: (senderName: string, message: string, info?: string, admin_reply?: string) => Promise<any>;
  updateSupportMessage?: (id: string, updates: { info?: string, admin_reply?: string, is_read?: boolean }) => Promise<any>;
  deleteMessage?: (id: string) => Promise<void>;
  refreshMaterials: () => Promise<void>;
  refreshProducts: () => Promise<void>;
  materialsLoading: boolean;
  productsLoading: boolean;
  refreshPendingApprovals: () => Promise<void>;
  assignedProjects: string[];
  currentProjectId: string | null;
  setActiveProject: (projectId: string | null) => Promise<void>;
  refreshPermissions: () => Promise<void>;
  customModules: Set<string>;
  isCustomManaged: boolean;
  permsLoaded: boolean;
}

const DataContext = createContext<DataContextType | undefined>(undefined);

export function DataProvider({ children }: { children: ReactNode }) {
  // Get auth user and sync it with data store user
  const authContext = useAuth();

  const [user, setUser] = useState<User | null>(null);
  const [shops, setShops] = useState<Shop[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [materialsLoading, setMaterialsLoading] = useState(true);
  const [productsLoading, setProductsLoading] = useState(true);
  const [approvalRequests, setApprovalRequests] = useState<any[]>([]);
  const [supportMessages, setSupportMessages] = useState<any[]>([]);
  const [pendingShops, setPendingShops] = useState<any[]>(() => {
    try { return JSON.parse(localStorage.getItem('pendingShopRequests') || '[]'); } catch { return []; }
  });
  const [pendingMaterials, setPendingMaterials] = useState<any[]>(() => {
    try { return JSON.parse(localStorage.getItem('pendingMaterialRequests') || '[]'); } catch { return []; }
  });
  const [materialApprovalRequests, setMaterialApprovalRequests] = useState<any[]>([]);
  const [flushAttemptCount, setFlushAttemptCount] = useState(0);
  const [lastFlushTime, setLastFlushTime] = useState(0);

  const [assignedProjects, setAssignedProjects] = useState<string[]>([]);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);

  const [customModules, setCustomModules] = useState<Set<string>>(new Set());
  const [isCustomManaged, setIsCustomManaged] = useState(false);
  const [permsLoaded, setPermsLoaded] = useState(false);

  /* =========================
     SYNC AUTH USER WITH DATA STORE USER
  ========================= */
  useEffect(() => {
    if (authContext?.user) {
      setUser(authContext.user as User);
      refreshPermissions();
    } else {
      setUser(null);
      setShops([]);
      setMaterials([]);
      setProducts([]);
      setApprovalRequests([]);
      setMaterialApprovalRequests([]);
      setSupportMessages([]);
    }
  }, [authContext?.user]);

  const refreshPermissions = async () => {
    try {
      const res = await apiFetch("/api/my-permissions");
      if (res.ok) {
        const data = await res.json();
        setAssignedProjects(data.projects || []);
        setCurrentProjectId(data.currentProjectId || null);
        setIsCustomManaged(!!data.isCustomManaged);
        setCustomModules(new Set(data.modules || []));
      } else {
        setIsCustomManaged(false);
        setCustomModules(new Set());
      }
    } catch (e) {
      console.warn('refreshPermissions failed', e);
      setIsCustomManaged(false);
      setCustomModules(new Set());
    } finally {
      setPermsLoaded(true);
    }
  };

  const setActiveProject = async (projectId: string | null) => {
    try {
      const res = await apiFetch("/api/set-active-project", {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId })
      });
      if (res.ok) {
        setCurrentProjectId(projectId);
        // Refresh project-dependent data
        await Promise.all([
          refreshMaterials(),
          refreshPendingApprovals()
        ]);
      }
    } catch (e) {
      console.warn('setActiveProject failed', e);
    }
  };

  // Helper function to normalize server material keys (snake_case) to client camelCase
  const normalizeMaterial = (mat: any) => ({
    id: mat.id,
    name: mat.name,
    code: mat.code,
    rate: mat.rate,
    shopId: mat.shop_id || mat.shopId || null,
    unit: mat.unit,
    category: mat.category,
    brandName: mat.brandname || mat.brandName || mat.brand || mat.make || "",
    modelNumber: mat.modelnumber || mat.modelNumber || mat.model || "",
    subCategory: mat.subcategory || mat.subCategory || "",
    product: mat.product || "",
    technicalSpecification: mat.technicalspecification || mat.technicalSpecification || "",
    dimensions: mat.dimensions || "",
    finish: mat.finishtype || mat.finish || "",
    metalType: mat.metaltype || mat.metalType || "",
    image: mat.image,
    attributes: mat.attributes || {},
    disabled: mat.disabled || false,
    vendorCategory: mat.vendor_category || mat.vendorCategory || "",
    taxCodeType: mat.tax_code_type || mat.taxCodeType || null,
    taxCodeValue: mat.tax_code_value || mat.taxCodeValue || "",
    hsnCode: mat.hsn_code || mat.hsnCode || mat.template_hsn_code || "",
    sacCode: mat.sac_code || mat.sacCode || mat.template_sac_code || "",
    created_at: mat.created_at || mat.submitted_at || null,
    is_project_pricing: mat.is_project_pricing || false,
    // Quantity-Based Project Pricing (additive, optional) — null/undefined
    // on every material that hasn't configured a range, exactly as before
    // this feature existed.
    min_quantity: mat.min_quantity ?? mat.minQuantity ?? null,
    max_quantity: mat.max_quantity ?? mat.maxQuantity ?? null,
    template_id: mat.template_id ?? mat.templateId ?? null,
    // Raw/snake_case fields kept alongside the camelCase ones above, purely
    // additive, so other parts of the app that expect the original
    // /api/materials response shape (e.g. MaterialPicker) can read this same
    // cached list instead of independently re-fetching the whole catalog.
    subcategory: mat.subcategory || mat.subCategory || "",
    category_name: mat.category_name || mat.category || "",
    subcategory_name: mat.subcategory_name || mat.subcategory || mat.subCategory || "",
    vendor_category: mat.vendor_category || mat.vendorCategory || "",
    tax_code_type: mat.tax_code_type || mat.taxCodeType || null,
    tax_code_value: mat.tax_code_value || mat.taxCodeValue || "",
    hsn_code: mat.hsn_code || mat.hsnCode || mat.template_hsn_code || "",
    sac_code: mat.sac_code || mat.sacCode || mat.template_sac_code || "",
    shop_name: mat.shop_name || "",
    shop_id: mat.shop_id || mat.shopId || null,
    updated_at: mat.updated_at || mat.created_at || null,
    technicalspecification: mat.technicalspecification || mat.technicalSpecification || "",
  } as Material);

  // Single, cache-bypassing refresh of the approved-materials catalog.
  // GET /api/materials is served with "Cache-Control: public, max-age=60,
  // stale-while-revalidate=300", so a plain fetch made right after an
  // approve/edit is answered from the browser's HTTP cache and returns the
  // OLD list. cache: 'reload' skips that cache for this request and stores
  // the fresh response, so later normal fetches (initial loads, react-query
  // consumers of the same URL) also see the new data.
  const refreshMaterials = async () => {
    try {
      const res = await apiFetch('/api/materials?include_disabled=1', { method: 'GET', cache: 'reload' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dd = await res.json();
      if (dd?.materials) {
        setMaterials(dd.materials.map(normalizeMaterial));
      }
      // Any react-query consumer of the same endpoint (e.g. RaisePORequest)
      // is otherwise pinned by the global staleTime: Infinity.
      queryClient.invalidateQueries({ queryKey: ['/api/materials'] });
    } catch (e) {
      console.warn('refreshMaterials failed', e);
    } finally {
      setMaterialsLoading(false);
    }
  };

  // Re-fetch the products list held in the store (loaded only once at app start).
  const refreshProducts = async () => {
    try {
      const dd = await getJSON('/api/products');
      if (dd?.products) {
        setProducts(dd.products.sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
      }
    } catch (e) {
      console.warn('refreshProducts failed', e);
    } finally {
      setProductsLoading(false);
    }
  };

  const refreshPendingApprovals = async () => {
    try {
      const res = await apiFetch("/api/material-submissions-pending-approval");
      if (res.ok) {
        const data = await res.json();
        const submissions = (data.submissions || []).map((s: any) => ({
          id: s.submission.id,
          status: "pending",
          source: s.submission.source || 'submission',
          requestType: s.submission.source === 'generate_bom' ? 'shop_rate_change' : undefined,
          generateBomChange: s.submission.source === 'generate_bom' ? {
            previousShopName: s.submission.previous_shop_name || '-',
            previousRate: s.submission.previous_rate || 0,
            requestedShopName: s.submission.requested_shop_name || '-',
            requestedRate: s.submission.rate || 0,
          } : undefined,
          material: {
            id: s.submission.id,
            name: s.submission.template_name || s.submission.material_name || "Supplier Material",
            code: s.submission.template_code || "",
            rate: s.submission.rate,
            unit: s.submission.unit,
            category: s.submission.category || s.submission.template_category || s.submission.template_category_name || "",
            subCategory: s.submission.subcategory || s.submission.sub_category || "",
            brandName: s.submission.brandname || s.submission.brandName || s.submission.brand || s.submission.make || "",
            modelNumber: s.submission.modelnumber || s.submission.modelNumber || "",
            technicalSpecification: s.submission.technicalspecification || s.submission.technicalSpecification || "",
            image: s.submission.image || s.submission.template_image || null,
            is_project_pricing: s.submission.is_project_pricing,
            // Quantity-Based Project Pricing — surface the submitted range
            // (if any) so the Approvals page can show it before the admin
            // decides to approve.
            min_quantity: s.submission.min_quantity,
            max_quantity: s.submission.max_quantity,
          },
          submittedBy: s.submission.source === 'material_edit' ? (s.submission.requested_by_name || "Unknown") : (s.submission.shop_name || "Supplier"),
          // Edit of an EXISTING material made by a non-admin: old vs new values for the admin to review
          editChange: s.submission.source === 'material_edit' ? (() => {
            let p: any = s.submission.edit_payload;
            if (typeof p === 'string') { try { p = JSON.parse(p); } catch { p = null; } }
            return {
              requestedBy: s.submission.requested_by_name || '',
              changes: p?.changes || {},
              previous: p?.previous || {},
              labels: p?.labels || {},
              previousShopName: s.submission.previous_shop_name || '',
              requestedShopName: s.submission.requested_shop_name || '',
              previousRate: s.submission.previous_rate,
              requestedRate: s.submission.rate,
              unit: s.submission.unit || '',
            };
          })() : undefined,
          // Requests raised by editing a Purchase Order (rate change / shop change)
          poChange: (s.submission.source === 'po_rate_change' || s.submission.source === 'po_shop_change') ? {
            type: s.submission.source,
            poNumber: s.submission.po_number || '',
            projectName: s.submission.po_project_name || '',
            requestedBy: s.submission.requested_by_name || '',
            reason: s.submission.po_reason || '',
            previousShopName: s.submission.previous_shop_name || '',
            requestedShopName: s.submission.requested_shop_name || s.submission.shop_name || '',
            previousRate: s.submission.previous_rate,
            requestedRate: s.submission.rate,
          } : undefined,
          // Requests raised by submitting quoted rates / new materials from Quotes
          quoteChange: (s.submission.source === 'quote_rate_update' || s.submission.source === 'quote_shop_material' || s.submission.source === 'quote_new_material') ? {
            type: s.submission.source,
            quoteNumber: s.submission.quote_number || '',
            quoteTitle: s.submission.quote_title || '',
            vendorName: s.submission.quote_vendor_name || '',
            requestedBy: s.submission.requested_by_name || s.submission.submitted_by_username || '',
            shopName: s.submission.requested_shop_name || s.submission.shop_name || '',
            previousShopName: s.submission.previous_shop_name || '',
            previousRate: s.submission.previous_rate,
            requestedRate: s.submission.rate,
            remarks: s.submission.quote_remarks || '',
          } : undefined,
          submittedAt: s.submission.submitted_at || s.submission.created_at,
          templateId: s.submission.template_id,
          shopId: s.submission.shop_id,
        }));
        setMaterialApprovalRequests(submissions);
      }
    } catch (e) {
      console.warn('refreshPendingApprovals failed', e);
    }
  };

  useEffect(() => {
    let mounted = true;
    setShops([]);
    setMaterials([]);
    setProducts([]);
    setMaterialsLoading(true);
    setProductsLoading(true);
    (async () => {
      // These six calls are all independent of each other, so fire them all
      // at once instead of awaiting each one in turn. Previously this was a
      // strict chain (shops, THEN materials, THEN products, THEN ...), so
      // e.g. materials — which pages like Create Item depend on — couldn't
      // even start loading until the shops call finished, and had to wait
      // even longer to render because the heavy products call was awaited
      // right after it, before the component ever got a chance to update.
      // Promise.allSettled lets each one populate the screen as soon as its
      // own response comes back, and one endpoint failing doesn't stop the
      // others from being applied.
      const materialsPromise = getJSON('/api/materials?include_disabled=1')
        .then((dd) => {
          if (!mounted) return;
          if (dd?.materials) {
            const normalized = dd.materials.map(normalizeMaterial);
            setMaterials(normalized.sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
          }
        })
        .catch((err) => {
          console.warn('load materials failed', err);
        })
        .finally(() => {
          if (mounted) setMaterialsLoading(false);
        });

      const productsPromise = getJSON('/api/products')
        .then((dd) => {
          if (!mounted) return;
          if (dd?.products) {
            setProducts(dd.products.sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
          }
        })
        .catch((err) => {
          console.warn('load products failed', err);
        })
        .finally(() => {
          if (mounted) setProductsLoading(false);
        });

      const [shopsRes, , , pendingShopsRes, , supportRes] = await Promise.allSettled([
        getJSON('/api/shops'),
        materialsPromise,
        productsPromise,
        getJSON('/api/shops-pending-approval'),
        refreshPendingApprovals(),
        getJSON('/api/support-messages'),
      ]);
      if (!mounted) return;

      if (shopsRes.status === 'fulfilled' && shopsRes.value?.shops) {
        setShops(shopsRes.value.shops.sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
      } else if (shopsRes.status === 'rejected') {
        console.warn('load shops failed', shopsRes.reason);
      }

      if (pendingShopsRes.status === 'fulfilled' && pendingShopsRes.value?.shops) {
        setApprovalRequests(pendingShopsRes.value.shops);
      } else if (pendingShopsRes.status === 'rejected') {
        console.warn('load pending shops failed', pendingShopsRes.reason);
      }

      if (supportRes.status === 'fulfilled' && supportRes.value?.messages) {
        setSupportMessages(supportRes.value.messages);
      } else if (supportRes.status === 'rejected') {
        console.warn('load support messages failed', supportRes.reason);
      }
    })();
    return () => { mounted = false };
  }, [authContext?.user?.id, (authContext?.user as any)?.orgPlan?.organizationId]);

  // persist pending queues to localStorage whenever they change
  useEffect(() => {
    try { localStorage.setItem('pendingShopRequests', JSON.stringify(pendingShops)); } catch (e) { /* ignore */ }
  }, [pendingShops]);
  useEffect(() => {
    try { localStorage.setItem('pendingMaterialRequests', JSON.stringify(pendingMaterials)); } catch (e) { /* ignore */ }
  }, [pendingMaterials]);

  // helper to flush pending queues when a token becomes available
  const flushPendingQueues = async () => {
    const now = Date.now();
    // Rate limit: don't try more than once per 5 seconds, and max 10 attempts total per session
    if (now - lastFlushTime < 5000 || flushAttemptCount >= 10) {
      return;
    }

    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('authToken') : null;
    if (!token) return;

    setFlushAttemptCount(c => c + 1);
    setLastFlushTime(now);

    // try flush shops first
    if (pendingShops.length > 0) {
      const remaining: any[] = [];
      for (const req of pendingShops) {
        try {
          const created = await submitShopForApproval(req.shop);
          if (created && created.id) {
            // refresh server pending list
            try { const ps = await getJSON('/api/shops-pending-approval'); if (ps?.shops) setApprovalRequests(ps.shops); } catch (e) { console.warn('refresh pending shops failed', e); }
            continue; // successful, don't keep
          }
        } catch (e) {
          console.warn('flush pending shop failed', e);
        }
        remaining.push(req);
      }
      setPendingShops(remaining);
    }

    if (pendingMaterials.length > 0) {
      const remainingMat: any[] = [];
      for (const req of pendingMaterials) {
        try {
          const created = await submitMaterialForApproval(req.material);
          if (created && created.id) {
            try { const pm = await getJSON('/api/materials-pending-approval'); if (pm?.materials) setMaterialApprovalRequests(pm.materials); } catch (e) { console.warn('refresh pending materials failed', e); }
            continue;
          }
        } catch (e) {
          console.warn('flush pending material failed', e);
        }
        remainingMat.push(req);
      }
      setPendingMaterials(remainingMat);
    }
  };

  // watch for auth token changes and user state to trigger flush (only once)
  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === 'authToken' && ev.newValue) {
        flushPendingQueues().catch((e) => console.warn('flush failed', e));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // try initial flush on mount when user is present
  useEffect(() => {
    if (user && pendingShops.length + pendingMaterials.length > 0) {
      flushPendingQueues().catch(() => { });
    }
  }, [user]);

  const login = (u: User) => setUser(u);
  const logout = () => setUser(null);

  const addShop = async (shop: Partial<Shop>) => {
    const data = await postJSON('/shops', shop);
    if (data?.shop) {
      setShops((p) => [data.shop, ...p]);
      return data.shop;
    }
    throw new Error('addShop: server did not return created shop');
  };

  const addMaterial = async (mat: Partial<Material>) => {
    const data = await postJSON('/materials', mat);
    if (data?.material) {
      // normalize server material
      const normalized = normalizeMaterial(data.material);
      setMaterials((p) => [normalized, ...p]);
      return data.material;
    }
    throw new Error('addMaterial: server did not return created material');
  };

  const submitShopForApproval = async (shop: Partial<Shop>) => {
    try {
      const data = await postJSON('/shops', shop);
      return data?.shop || null;
    } catch (e: any) {
      // A conflict (e.g. vendor email already used) must be shown, not queued for retry.
      if (/^HTTP 409/.test(e?.message || "")) throw e;
      console.warn('[submitShopForApproval] server submit failed, enqueueing locally', e?.message || e);
      const req = { id: Math.random().toString(), shop };
      setPendingShops((p) => [req, ...p]);
      return null;
    }
  };

  const submitMaterialForApproval = async (mat: Partial<Material>) => {
    try {
      const data = await postJSON('/materials', mat);
      return data?.material || null;
    } catch (e: any) {
      console.warn('[submitMaterialForApproval] server submit failed, enqueueing locally', e?.message || e);
      const req = { id: Math.random().toString(), material: mat };
      setPendingMaterials((p) => [req, ...p]);
      return null;
    }
  };

  const deleteShop = async (id: string, action?: 'archive' | 'trash') => {
    console.log('[deleteShop] attempting to delete shop', id);
    try {
      const url = action ? `/shops/${id}?action=${action}` : `/shops/${id}`;
      const res = await apiFetch(url, { method: 'DELETE' });
      console.log('[deleteShop] response status:', res.status);
      if (res.ok) {
        // successful delete on server, update local list
        console.log('[deleteShop] delete successful, removing from local list');
        setShops((p) => p.filter(s => s.id !== id));
        return;
      }
      // server returned non-ok response; log and fallthrough to re-sync
      try { const txt = await res.text(); console.warn('[deleteShop] failed:', res.status, txt); } catch { console.warn('[deleteShop] failed:', res.status); }
    } catch (e) {
      console.warn('[deleteShop] exception:', e);
    }
    // Re-sync from server to restore accurate state when delete failed
    console.log('[deleteShop] re-syncing from server');
    try { const dd = await getJSON('/api/shops'); if (dd?.shops) setShops(dd.shops); } catch (e) { console.warn('refresh shops failed', e); }
  };

  const deleteMaterial = async (id: string, action?: 'archive' | 'trash') => {
    console.log('[deleteMaterial] attempting to delete material', id);
    try {
      const url = action ? `/materials/${id}?action=${action}` : `/materials/${id}`;
      const res = await apiFetch(url, { method: 'DELETE' });
      console.log('[deleteMaterial] response status:', res.status);
      if (res.ok) {
        console.log('[deleteMaterial] delete successful, removing from local list');
        setMaterials((p) => p.filter(m => m.id !== id));
        return;
      }
      try { const txt = await res.text(); console.warn('[deleteMaterial] failed:', res.status, txt); } catch { console.warn('[deleteMaterial] failed:', res.status); }
    } catch (e) {
      console.warn('[deleteMaterial] exception:', e);
    }
    console.log('[deleteMaterial] re-syncing from server');
    try { const dd = await getJSON('/api/materials?include_disabled=1'); if (dd?.materials) setMaterials(dd.materials.map(normalizeMaterial)); } catch (e) { console.warn('refresh materials failed', e); }
  };

  const approveShop = async (id: string) => {
    const data = await postJSON(`/shops/${id}/approve`, {});
    try { const dd = await getJSON('/api/shops'); if (dd?.shops) setShops(dd.shops); } catch (e) { console.warn('approveShop refresh failed', e); }
    return data?.shop;
  };

  const rejectShop = async (id: string, reason?: string | null) => {
    const data = await postJSON(`/shops/${id}/reject`, { reason });
    // Remove from local approval requests immediately
    setApprovalRequests((prev) => prev.filter((r: any) => r.id !== id));
    // Also refresh shops from server
    try { const dd = await getJSON('/api/shops'); if (dd?.shops) setShops(dd.shops); } catch (e) { console.warn('rejectShop refresh failed', e); }
    // Refresh pending approvals list
    try { const ps = await getJSON('/api/shops-pending-approval'); if (ps?.shops) setApprovalRequests(ps.shops); } catch (e) { console.warn('rejectShop pending refresh failed', e); }
    return data;
  };

  const approveMaterial = async (id: string, source?: string) => {
    let res;
    if (source === 'submission' || source === 'generate_bom' || source === 'new_material' || source === 'same_price' || source === 'material_edit' || source === 'po_rate_change' || source === 'po_shop_change' || source === 'quote_rate_update' || source === 'quote_shop_material' || source === 'quote_new_material') {
      res = await apiFetch(`/material-submissions/${id}/approve`, { method: 'POST' });
    } else {
      res = await apiFetch(`/materials/${id}/approve`, { method: 'POST' });
    }

    if (res.ok) {
      setMaterialApprovalRequests(prev => prev.filter(r => r.id !== id));

      // Refresh EVERYTHING to ensure sync
      try {
        await refreshPendingApprovals(); // Clear from "pending" list
        await refreshMaterials();
      } catch (e) { console.warn('approveMaterial refresh failed', e); }
      return res.json();
    }
    throw new Error('Approval failed');
  };

  const rejectMaterial = async (id: string, reason?: string | null, source?: string) => {
    let res;
    if (source === 'submission' || source === 'generate_bom' || source === 'new_material' || source === 'same_price' || source === 'material_edit' || source === 'po_rate_change' || source === 'po_shop_change' || source === 'quote_rate_update' || source === 'quote_shop_material' || source === 'quote_new_material') {
      res = await apiFetch(`/material-submissions/${id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
    } else {
      res = await apiFetch(`/materials/${id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
    }

    if (res.ok) {
      setMaterialApprovalRequests(prev => prev.filter(r => r.id !== id));

      // Refresh pending list to ensure it disappears locally
      try {
        await refreshPendingApprovals();
        await refreshMaterials();
      } catch (e) { console.warn('rejectMaterial refresh failed', e); }
      return res.json();
    }
    throw new Error('Rejection failed');
  };

  const addSupportMessage = async (senderName: string, message: string, info?: string, admin_reply?: string) => {
    try {
      const data = await postJSON('/support-messages', {
        senderName,
        message,
        info: info || null,
        admin_reply: admin_reply || null,
      });
      if (data?.message) {
        setSupportMessages((p) => [data.message, ...p]);
        return data.message;
      }
    } catch (e) {
      console.warn('addSupportMessage failed', e);
      throw e;
    }
  };

  const updateSupportMessage = async (id: string, updates: { info?: string, admin_reply?: string, is_read?: boolean }) => {
    try {
      const res = await apiFetch(`/api/support-messages/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (res.ok) {
        const data = await res.json();
        const updated = data.message || data;
        setSupportMessages((p) => p.map((m: any) => m.id === id ? updated : m));
        return updated;
      }
      throw new Error('Failed to update message');
    } catch (e) {
      console.warn('updateSupportMessage failed', e);
      throw e;
    }
  };

  const deleteMessage = async (id: string) => {
    try {
      const res = await apiFetch(`/api/support-messages/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setSupportMessages((p) => p.filter((m: any) => m.id !== id));
        return;
      }
      throw new Error('Failed to delete message');
    } catch (e) {
      console.warn('deleteMessage failed', e);
      throw e;
    }
  };

  const contextValue: DataContextType = {
    user,
    login,
    logout,
    shops,
    materials,
    products,
    approvalRequests,
    supportMessages,
    pendingShops,
    pendingMaterials,
    materialApprovalRequests,
    setApprovalRequests,
    setMaterialApprovalRequests,
    addShop,
    addMaterial,
    deleteShop,
    deleteMaterial,
    approveShop,
    rejectShop,
    approveMaterial,
    rejectMaterial,
    submitShopForApproval,
    submitMaterialForApproval,
    addSupportMessage,
    updateSupportMessage,
    deleteMessage,
    refreshMaterials,
    refreshProducts,
    materialsLoading,
    productsLoading,
    refreshPendingApprovals,
    assignedProjects,
    currentProjectId,
    setActiveProject,
    refreshPermissions,
    customModules,
    isCustomManaged,
    permsLoaded,
  };

  return (
    <DataContext.Provider value={contextValue}>
      {children}
    </DataContext.Provider>
  );
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used inside DataProvider');
  return ctx;
}