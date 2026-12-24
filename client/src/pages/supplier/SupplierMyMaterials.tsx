import { useState, useEffect } from "react";
import { SupplierLayout } from "@/components/layout/SupplierLayout";
import { useAuth } from "@/lib/auth-context";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Package,
  Search,
  Loader2,
  Ruler,
  AlertCircle,
  SlidersHorizontal,
  CheckCircle2,
  Clock,
  XCircle,
  LayoutGrid,
  List,
} from "lucide-react";

interface Material {
  id: string;
  name: string;
  code?: string;
  rate?: number | string;
  unit?: string;
  category?: string;
  subcategory?: string;
  brandname?: string;
  modelnumber?: string;
  technicalspecification?: string;
  dimensions?: string;
  finishtype?: string;
  metaltype?: string;
  image?: string;
  shop_name?: string;
  shop_id?: string;
  approved?: boolean | null;
  source?: "material" | "submission";
}

interface Shop {
  id: string;
  name: string;
  location?: string;
}

export default function SupplierMyMaterials() {
  const { user } = useAuth();

  // Shop info for layout
  const [shopName, setShopName] = useState("");
  const [shopLocation, setShopLocation] = useState("");

  // Data
  const [shops, setShops] = useState<Shop[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState("");
  const [selectedShop, setSelectedShop] = useState<string>("all");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [selectedStatus, setSelectedStatus] = useState<string>("all");
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");

  useEffect(() => {
    loadAll();
  }, []);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const token = localStorage.getItem("authToken");
      const headers: Record<string, string> = token
        ? { Authorization: `Bearer ${token}` }
        : {};

      // Use the dedicated supplier endpoint that reads from BOTH tables
      const res = await fetch("/api/supplier/my-materials?lite=1", { headers });
      if (!res.ok) {
        const msg = await res.text();
        setError(`Failed to load materials (${res.status}): ${msg}`);
        return;
      }

      const data = await res.json();
      const mats: Material[] = data.materials || [];
      const fetchedShops: Shop[] = data.shops || [];

      setMaterials(mats);
      setShops(fetchedShops);

      // Set sidebar shop name from first shop
      if (fetchedShops.length > 0) {
        setShopName(fetchedShops[0].name);
        setShopLocation((fetchedShops[0] as any).location || "");
      }

      // Fetch the pictures in the background and add them to the list already on screen.
      fetch("/api/supplier/my-materials", { headers })
        .then((r) => (r.ok ? r.json() : null))
        .then((full) => {
          if (full?.materials) setMaterials(full.materials);
        })
        .catch((err) => console.warn("Could not load material pictures:", err));
    } catch (err: any) {
      console.error("SupplierMyMaterials load error:", err);
      setError("Unexpected error loading materials.");
    } finally {
      setLoading(false);
    }
  };

  // Derived filter options
  const categories = Array.from(
    new Set(materials.map((m) => m.category).filter(Boolean))
  ).sort() as string[];

  const statusLabel = (m: Material) => {
    if (m.approved === true) return "approved";
    if (m.approved === false) return "rejected";
    return "pending";
  };

  // Filtered list
  const filtered = materials.filter((m) => {
    const q = search.toLowerCase();
    const matchSearch =
      !q ||
      (m.name || "").toLowerCase().includes(q) ||
      (m.code || "").toLowerCase().includes(q) ||
      (m.category || "").toLowerCase().includes(q) ||
      (m.brandname || "").toLowerCase().includes(q);

    const matchShop = selectedShop === "all" || m.shop_id === selectedShop;
    const matchCat =
      selectedCategory === "all" || m.category === selectedCategory;
    const matchStatus =
      selectedStatus === "all" || statusLabel(m) === selectedStatus;

    return matchSearch && matchShop && matchCat && matchStatus;
  });

  // Counts for chips
  const approvedCount = materials.filter((m) => m.approved === true).length;
  const pendingCount = materials.filter((m) => m.approved == null).length;
  const rejectedCount = materials.filter((m) => m.approved === false).length;

  const hasShopFilter = shops.length > 1;

  const counters = [
    { label: "Approved", value: approvedCount, icon: CheckCircle2, tone: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    { label: "Pending", value: pendingCount, icon: Clock, tone: "bg-amber-50 text-amber-700 border-amber-200" },
    { label: "Rejected", value: rejectedCount, icon: XCircle, tone: "bg-red-50 text-red-700 border-red-200" },
    { label: "Shown", value: filtered.length, icon: Package, tone: "bg-[#2e1650] text-white border-[#2e1650]" },
  ];

  return (
    <SupplierLayout
      shopName={shopName}
      shopLocation={shopLocation}
      shopApproved={true}
    >
      <div className="min-h-full bg-[#F8F7FC]">
        <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-4">

          {/* ── Header ── */}
          <div className={`${PANEL} p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4`}>
            <div className="min-w-0">
              <h1 className="text-2xl font-bold tracking-tight text-slate-900" style={{ fontFamily: "inherit" }}>
                My Materials
              </h1>
              <p className="mt-1 text-sm text-slate-600">All materials under your shop — read-only view.</p>
            </div>

            <div className="flex flex-wrap items-center gap-2 xl:justify-end">
              {counters.map(({ label, value, icon: Icon, tone }) => (
                <div key={label} className={`h-9 px-3 rounded-lg border text-[13px] font-semibold inline-flex items-center gap-2 ${tone}`}>
                  <Icon size={14} />
                  <span className="tabular-nums">{value}</span> {label}
                </div>
              ))}
              <div className="h-9 flex items-center gap-1 rounded-lg border border-slate-200 bg-white p-1">
                {([["list", List, "List view"], ["grid", LayoutGrid, "Grid view"]] as const).map(([mode, Icon, title]) => (
                  <button
                    key={mode}
                    onClick={() => setViewMode(mode)}
                    title={title}
                    aria-label={title}
                    aria-pressed={viewMode === mode}
                    className={`h-7 w-8 inline-flex items-center justify-center rounded-md transition-colors ${viewMode === mode ? "bg-violet-100 text-violet-800" : "text-slate-400 hover:text-slate-700"}`}
                  >
                    <Icon size={16} />
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* ── Error ── */}
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-sm font-medium flex items-center gap-2">
              <AlertCircle size={16} /> {error}
            </div>
          )}

          {/* ── Filters ── */}
          <div className={`${PANEL} p-5`}>
            <div className="flex items-center gap-2 mb-3">
              <SlidersHorizontal size={16} className="text-violet-700" />
              <span className="text-sm font-semibold text-slate-900">Filters</span>
            </div>
            <div className={`grid grid-cols-1 sm:grid-cols-2 gap-4 ${hasShopFilter ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
              <div className="space-y-1.5 min-w-0">
                <Label className={LABEL}>Search</Label>
                <div className="relative">
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Name, code, brand…"
                    className="h-10 pl-9 rounded-lg border-slate-200 text-sm"
                  />
                </div>
              </div>

              {/* Shop filter — only shown if >1 shop */}
              {hasShopFilter && (
                <div className="space-y-1.5 min-w-0">
                  <Label className={LABEL}>Shop</Label>
                  <select value={selectedShop} onChange={(e) => setSelectedShop(e.target.value)} className={SELECT}>
                    <option value="all">All Shops</option>
                    {shops.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </div>
              )}

              <div className="space-y-1.5 min-w-0">
                <Label className={LABEL}>Category</Label>
                <select value={selectedCategory} onChange={(e) => setSelectedCategory(e.target.value)} className={SELECT}>
                  <option value="all">All Categories</option>
                  {categories.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5 min-w-0">
                <Label className={LABEL}>Status</Label>
                <select value={selectedStatus} onChange={(e) => setSelectedStatus(e.target.value)} className={SELECT}>
                  <option value="all">All Statuses</option>
                  <option value="approved">Approved</option>
                  <option value="pending">Pending</option>
                  <option value="rejected">Rejected</option>
                </select>
              </div>
            </div>
          </div>

          {/* ── Content ── */}
          {loading ? (
            <div className={`${PANEL} flex flex-col items-center justify-center py-16 gap-3`}>
              <Loader2 className="w-8 h-8 animate-spin text-violet-600" />
              <p className="text-slate-600 text-sm font-medium">Loading your materials…</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className={`${PANEL} flex flex-col items-center justify-center py-16 gap-3 text-center px-6`}>
              <AlertCircle size={28} className="text-slate-300" />
              <div>
                <p className="font-semibold text-slate-800 text-base">
                  {materials.length === 0 ? "No materials found for your shop" : "No materials match your filters"}
                </p>
                <p className="text-slate-500 text-sm mt-1">
                  {materials.length === 0
                    ? "Submit materials via Manage Materials to see them here."
                    : "Try adjusting your search or filter criteria."}
                </p>
              </div>
            </div>
          ) : viewMode === "list" ? (
            <div className={`${PANEL} overflow-hidden`}>
              <div className={`hidden xl:grid ${COLUMNS} px-5 py-3 bg-[#F1EFFA] text-xs font-semibold text-slate-600 uppercase tracking-wide`}>
                <div>Product Name</div>
                <div>Category</div>
                <div>Brand</div>
                <div>Shop</div>
                <div className="text-right">Rate</div>
              </div>
              <div className="divide-y divide-slate-100">
                {filtered.map((material) => (
                  <MaterialListRow key={material.id} material={material} />
                ))}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
              {filtered.map((material) => (
                <MaterialCard key={material.id} material={material} />
              ))}
            </div>
          )}
        </div>
      </div>
    </SupplierLayout>
  );
}

// ── Shared styles ─────────────────────────────────────────────────────────────
const PANEL = "bg-white rounded-xl border border-slate-200/80 shadow-sm";
const LABEL = "text-[13px] font-semibold text-slate-700";
const SELECT = "w-full h-10 rounded-lg border border-slate-200 px-3 text-sm bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-violet-500/30";
// One definition so the header and every row always line up.
const COLUMNS = "xl:grid-cols-[minmax(0,1fr)_130px_130px_180px_130px] gap-4";
const PILL = "inline-block max-w-full break-words rounded-md px-2 py-1 text-xs font-medium";

const formatRate = (rate?: number | string) =>
  rate
    ? parseFloat(String(rate)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : null;

// ── Approval status badge ─────────────────────────────────────────────────────
function StatusBadge({ approved }: { approved?: boolean | null }) {
  const [label, Icon, tone] =
    approved === true ? (["Approved", CheckCircle2, "bg-emerald-50 text-emerald-700 border-emerald-200"] as const)
      : approved === false ? (["Rejected", XCircle, "bg-red-50 text-red-700 border-red-200"] as const)
        : (["Pending", Clock, "bg-amber-50 text-amber-700 border-amber-200"] as const);
  return (
    <span className={`inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs font-semibold ${tone}`}>
      <Icon size={12} /> {label}
    </span>
  );
}

// Label shown above a value only when the columns are stacked.
function CellLabel({ children }: { children: string }) {
  return <p className="xl:hidden mb-1 text-xs font-medium text-slate-400">{children}</p>;
}

const EMPTY = <span className="text-slate-300 text-sm">—</span>;

// ── Individual Material Row (list view) ──────────────────────────────────────
function MaterialListRow({ material }: { material: Material }) {
  const rate = formatRate(material.rate);

  return (
    <div className={`grid grid-cols-2 sm:grid-cols-4 ${COLUMNS} items-center px-5 py-3 xl:min-h-[76px] hover:bg-violet-50/40 transition-colors`}>
      <div className="col-span-2 sm:col-span-4 xl:col-span-1 flex items-center gap-3 min-w-0">
        <div className="w-12 h-12 rounded-lg bg-slate-50 flex items-center justify-center overflow-hidden flex-shrink-0 border border-slate-200/80">
          {material.image ? (
            <img src={material.image} alt={material.name} className="w-full h-full object-cover" />
          ) : (
            <Package size={20} className="text-slate-300" strokeWidth={1.5} />
          )}
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-snug text-slate-900 break-words">{material.name}</p>
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            <StatusBadge approved={material.approved} />
            {material.code && <span className="text-xs text-slate-500">#{material.code}</span>}
          </div>
        </div>
      </div>

      <div className="min-w-0">
        <CellLabel>Category</CellLabel>
        {material.category ? <span className={`${PILL} bg-violet-50 text-violet-800`}>{material.category}</span> : EMPTY}
      </div>

      <div className="min-w-0">
        <CellLabel>Brand</CellLabel>
        {material.brandname ? <span className={`${PILL} bg-blue-50 text-blue-700`}>{material.brandname}</span> : EMPTY}
      </div>

      <div className="min-w-0">
        <CellLabel>Shop</CellLabel>
        {material.shop_name ? <p className="text-[13px] leading-snug text-slate-600 break-words">{material.shop_name}</p> : EMPTY}
      </div>

      <div className="min-w-0 xl:text-right">
        <CellLabel>Rate</CellLabel>
        {rate ? (
          <>
            <p className="text-sm font-bold text-slate-900 tabular-nums">₹{rate}</p>
            {material.unit && <p className="text-xs text-slate-500">{material.unit}</p>}
          </>
        ) : EMPTY}
      </div>
    </div>
  );
}

// ── Individual Material Card ──────────────────────────────────────────────────
function MaterialCard({ material }: { material: Material }) {
  const rate = formatRate(material.rate);
  const details = [material.brandname, material.subcategory, material.finishtype].filter(Boolean) as string[];

  return (
    <div className={`${PANEL} overflow-hidden flex flex-col hover:shadow-md transition-shadow`}>
      <div className="w-full h-36 bg-slate-50 flex items-center justify-center overflow-hidden border-b border-slate-100">
        {material.image ? (
          <img src={material.image} alt={material.name} className="w-full h-full object-cover" />
        ) : (
          <Package size={36} className="text-slate-300" strokeWidth={1.5} />
        )}
      </div>

      <div className="p-4 flex-1 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <StatusBadge approved={material.approved} />
          {material.category && <span className={`${PILL} bg-violet-50 text-violet-800`}>{material.category}</span>}
        </div>

        <div>
          <p className="text-sm font-semibold leading-snug text-slate-900 break-words">{material.name}</p>
          {material.code && <p className="mt-0.5 text-xs text-slate-500">#{material.code}</p>}
        </div>

        {rate && (
          <p className="text-base font-bold text-slate-900 tabular-nums">
            ₹{rate}
            {material.unit && <span className="text-xs font-medium text-slate-500"> / {material.unit}</span>}
          </p>
        )}

        {(details.length > 0 || material.dimensions) && (
          <div className="flex flex-wrap gap-1.5">
            {details.map((d, i) => (
              <span key={i} className={`${PILL} bg-slate-100 text-slate-600`}>{d}</span>
            ))}
            {material.dimensions && (
              <span className={`${PILL} bg-slate-100 text-slate-600`}>
                <Ruler size={11} className="inline mr-1" />{material.dimensions}
              </span>
            )}
          </div>
        )}

        {material.shop_name && (
          <p className="mt-auto pt-3 border-t border-slate-100 text-xs text-slate-500 break-words">{material.shop_name}</p>
        )}
      </div>
    </div>
  );
}