import React, { useEffect, useState, useCallback } from "react";
import { Link, useLocation } from "wouter";
import { Layout } from "@/components/layout/Layout";
import { SupplierLayout } from "@/components/layout/SupplierLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Plus, Trash2, Calendar, Layers, Lock, AlertCircle, Check, X, ChevronDown, Copy, ArrowUpDown, Star, Filter, Search, RefreshCw, FilePlus2, ExternalLink, MoreHorizontal, List, LayoutGrid, Droplets, Building2, Container, Hammer, Ruler, Zap } from "lucide-react";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { useAuth } from "@/lib/auth-context";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { DeleteConfirmationDialog } from "@/components/ui/DeleteConfirmationDialog";
import BoqTabBar from "@/components/BoqTabBar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// Group plans by their root (parent_plan_id or id)
interface PlanGroup {
  rootId: string;
  projectName: string;
  projectId: string | null;
  name: string;
  versions: any[];
}

function groupPlansByRoot(plans: any[]): PlanGroup[] {
  const groups: Record<string, PlanGroup> = {};

  for (const plan of plans) {
    const rootId = plan.parent_plan_id || plan.id;
    if (!groups[rootId]) {
      groups[rootId] = {
        rootId,
        projectName: plan.project_name || "No Project",
        projectId: plan.project_id || null,
        name: plan.name,
        versions: [],
      };
    }
    groups[rootId].versions.push(plan);
  }

  // Sort versions within each group
  for (const g of Object.values(groups)) {
    g.versions.sort((a, b) => (b.version_number || 1) - (a.version_number || 1));
    // Use the name from the latest version
    g.name = g.versions[0]?.name || g.name;
    g.projectName = g.versions[0]?.project_name || g.projectName;
  }

  return Object.values(groups).sort((a, b) => {
    // Sort by most recent version's created_at DESC
    const aDate = new Date(a.versions[0]?.created_at || 0).getTime();
    const bDate = new Date(b.versions[0]?.created_at || 0).getTime();
    return bDate - aDate;
  });
}

const VERSION_STATUS_STYLE: Record<string, { badge: string; dot: string }> = {
  draft: { badge: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
  submitted: { badge: "bg-blue-50 text-blue-700", dot: "bg-blue-500" },
  approved: { badge: "bg-green-100 text-green-800", dot: "bg-green-600" },
  locked: { badge: "bg-slate-100 text-slate-600", dot: "bg-slate-500" },
};

// V1 = light blue, V2 = light violet, etc. (cycles)
const VERSION_BADGE_COLORS = [
  "bg-blue-50 text-blue-600",
  "bg-violet-100 text-violet-600",
  "bg-sky-100 text-sky-700",
  "bg-fuchsia-50 text-fuchsia-600",
];
const versionBadgeColor = (n: number) => VERSION_BADGE_COLORS[(Math.max(1, n) - 1) % VERSION_BADGE_COLORS.length];

// Decorative per-plan icon tile (stable per plan root id)
const PLAN_ICONS = [
  { Icon: Droplets, tile: "bg-sky-50 text-sky-600" },
  { Icon: Building2, tile: "bg-violet-100 text-violet-600" },
  { Icon: Container, tile: "bg-emerald-50 text-emerald-600" },
  { Icon: LayoutGrid, tile: "bg-orange-50 text-orange-500" },
  { Icon: Hammer, tile: "bg-amber-50 text-amber-600" },
  { Icon: Ruler, tile: "bg-rose-50 text-rose-500" },
  { Icon: Zap, tile: "bg-yellow-50 text-yellow-600" },
];
function planIconFor(rootId: string) {
  let h = 0;
  for (let i = 0; i < rootId.length; i++) h = (h * 31 + rootId.charCodeAt(i)) >>> 0;
  return PLAN_ICONS[h % PLAN_ICONS.length];
}

function formatPlanDate(value: any): string {
  if (!value) return "—";
  const d = new Date(value);
  return isNaN(d.getTime()) ? "—" : format(d, "dd/MM/yyyy");
}

export default function SketchPlans() {
  const [plans, setPlans] = useState<any[]>([]);
  const [planSearch, setPlanSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [showRequestsDialog, setShowRequestsDialog] = useState(false);
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const isSupplier = user?.role === 'supplier';
  const [shopInfo, setShopInfo] = useState({ name: "", location: "" });
  const [deleteConfirm, setDeleteConfirm] = useState<{ isOpen: boolean; id: string; name: string } | null>(null);
  // Per-group selected version id
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({});
  const [creatingVersion, setCreatingVersion] = useState<string | null>(null);
  const [showTasksMode, setShowTasksMode] = useState(false);
  const [assignedTasks, setAssignedTasks] = useState<any[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [projects, setProjects] = useState<any[]>([]);
  const [cloneDialog, setCloneDialog] = useState<{ isOpen: boolean; sourceId: string; name: string; projectId: string; versions: any[] } | null>(null);
  const [isCloning, setIsCloning] = useState(false);
  const [sortBy, setSortBy] = useState<string>('date');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [pinnedPlans, setPinnedPlans] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('sketch_pinned_plans') || '[]'); } catch { return []; }
  });

  const [viewMode, setViewMode] = useState<'list' | 'grid'>(() => {
    try { return localStorage.getItem('sketch_plans_view') === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
  });
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});

  const togglePin = useCallback((rootId: string) => {
    setPinnedPlans(prev => {
      const next = prev.includes(rootId) ? prev.filter(id => id !== rootId) : [...prev, rootId];
      localStorage.setItem('sketch_pinned_plans', JSON.stringify(next));
      return next;
    });
  }, []);

  useEffect(() => {
    if (isSupplier) {
      const loadShop = async () => {
        try {
          const r = await apiFetch("/api/supplier/my-shops");
          if (r.ok) {
            const { shops } = await r.json();
            if (shops?.length > 0) {
              setShopInfo({ name: shops[0].name, location: shops[0].location || "" });
            }
          }
        } catch (e) { console.error("shop load error", e); }
      };
      loadShop();
    }
  }, [isSupplier]);

  const loadPlans = async () => {
    try {
      setLoading(true);
      const res = await apiFetch("/api/sketch-plans");
      if (res.ok) {
        const data = await res.json();
        setPlans(data.plans || []);
      }
    } catch (err) {
      console.error("Failed to load sketch plans", err);
      toast({ title: "Error", description: "Failed to load sketch plans", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const loadAssignedTasks = async () => {
    try {
      setLoadingTasks(true);
      const res = await apiFetch("/api/sketch-plans/assigned-tasks");
      if (res.ok) {
        const data = await res.json();
        setAssignedTasks(data.tasks || []);
      }
    } catch (err) {
      console.error("Failed to load tasks", err);
    } finally {
      setLoadingTasks(false);
    }
  };

  const loadProjects = async () => {
    try {
      const res = await apiFetch("/api/boq-projects");
      if (res.ok) {
        const data = await res.json();
        setProjects(data.projects || []);
      }
    } catch (err) {
      console.error("Failed to load projects", err);
    }
  };

  const updateTaskStatus = async (taskId: string, status: string) => {
    try {
      const res = await apiFetch(`/api/sketch-plans/assigned-tasks/${taskId}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status })
      });
      if (res.ok) {
        toast({ title: "Success", description: `Task marked as ${status}` });
        loadAssignedTasks();
      }
    } catch (err) {
      toast({ title: "Error", description: "Failed to update task", variant: "destructive" });
    }
  };

  useEffect(() => {
    loadPlans();
    loadAssignedTasks();
    loadProjects();
  }, []);

  // Init selected version to latest per group
  useEffect(() => {
    const groups = groupPlansByRoot(plans);
    const init: Record<string, string> = {};
    for (const g of groups) {
      if (!selectedVersions[g.rootId] || !g.versions.find(v => v.id === selectedVersions[g.rootId])) {
        init[g.rootId] = g.versions[0]?.id || "";
      }
    }
    if (Object.keys(init).length > 0) {
      setSelectedVersions(prev => ({ ...init, ...prev }));
    }
  }, [plans]);

  const deletePlan = (id: string) => {
    const plan = plans.find(p => p.id === id);
    if (!plan) return;
    setDeleteConfirm({
      isOpen: true,
      id: id,
      name: plan.name || "Sketch Plan"
    });
  };

  const confirmDelete = async (action: 'archive' | 'trash') => {
    if (!deleteConfirm) return;
    try {
      const res = await apiFetch(`/api/sketch-plans/${deleteConfirm.id}?action=${action}`, { method: "DELETE" });
      if (res.ok) {
        toast({ title: action === 'trash' ? "Plan moved to trash" : "Plan archived" });
        loadPlans();
      }
    } catch (err) {
      toast({ title: "Error", description: "Failed to delete plan", variant: "destructive" });
    } finally {
      setDeleteConfirm(null);
    }
  };

  const handleCreateNewVersion = async (group: PlanGroup) => {
    const currentVersionId = selectedVersions[group.rootId] || group.versions[0]?.id;
    if (!currentVersionId) return;
    setCreatingVersion(group.rootId);
    try {
      const res = await apiFetch(`/api/sketch-plans/${currentVersionId}/new-version`, { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        toast({ title: "Version Created", description: `Version ${data.version_number} created from current plan` });
        await loadPlans();
        // Auto-select the new version
        setSelectedVersions(prev => ({ ...prev, [group.rootId]: data.id }));
      } else {
        toast({ title: "Error", description: "Failed to create new version", variant: "destructive" });
      }
    } catch (e) {
      toast({ title: "Error", description: "Failed to create new version", variant: "destructive" });
    } finally {
      setCreatingVersion(null);
    }
  };

  const handleClonePlan = async () => {
    if (!cloneDialog || !cloneDialog.sourceId) return;
    setIsCloning(true);
    try {
      const res = await apiFetch(`/api/sketch-plans/${cloneDialog.sourceId}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cloneDialog.name,
          projectId: cloneDialog.projectId === "none" ? null : cloneDialog.projectId
        })
      });

      if (res.ok) {
        const data = await res.json();
        toast({ title: "Plan Cloned", description: `"${cloneDialog.name}" has been created as a new plan.` });
        setCloneDialog(null);
        await loadPlans();
        // Redirect to edit the new plan
        setLocation(`/edit-sketch-plan/${data.id}`);
      } else {
        const data = await res.json();
        toast({
          title: "Error",
          description: data.details ? `Failed: ${data.details}` : (data.message || "Failed to clone plan"),
          variant: "destructive"
        });
      }
    } catch (error) {
      toast({ title: "Error", description: "Failed to clone plan", variant: "destructive" });
    } finally {
      setIsCloning(false);
    }
  };

  const handleEditRequest = async (planId: string, action: 'approve' | 'reject') => {
    try {
      const res = await apiFetch(`/api/sketch-plans/${planId}/handle-unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });
      if (res.ok) {
        toast({ title: "Success", description: `Edit request ${action}d successfully` });
        loadPlans();
        if (pendingRequests.length <= 1) setShowRequestsDialog(false);
      } else {
        toast({ title: "Error", description: `Failed to ${action} request`, variant: "destructive" });
      }
    } catch (err) {
      toast({ title: "Error", description: "Error handling request", variant: "destructive" });
    }
  };

  const pendingRequests = plans.filter(p => p.is_locked && p.request_status === 'pending');
  const isAdmin = user?.role === 'admin';

  const filteredGroups = groupPlansByRoot(plans).filter(g => {
    const search = planSearch.trim().toLowerCase();
    const matchesSearch = !search || [g.name, g.projectName, g.rootId, ...g.versions.map(v => v.location)].some(
      val => String(val || "").toLowerCase().includes(search)
    );
    if (!matchesSearch) return false;

    // Date filter
    if (dateFilter) {
      const filterDate = new Date(dateFilter).toDateString();
      const hasMatch = g.versions.some(v => {
        if (v.plan_date) return new Date(v.plan_date).toDateString() === filterDate;
        if (v.created_at) return new Date(v.created_at).toDateString() === filterDate;
        return false;
      });
      if (!hasMatch) return false;
    }

    // Status filter
    if (statusFilter === 'pinned') {
      if (!pinnedPlans.includes(g.rootId)) return false;
    } else if (statusFilter !== 'all') {
      const selectedPlanForGroup = g.versions[0];
      const planStatus = selectedPlanForGroup?.is_locked ? 'locked' : (selectedPlanForGroup?.version_status || 'draft');
      if (statusFilter !== planStatus) return false;
    }

    return true;
  }).sort((a, b) => {
    // Pinned plans always come first
    const aPin = pinnedPlans.includes(a.rootId) ? 0 : 1;
    const bPin = pinnedPlans.includes(b.rootId) ? 0 : 1;
    if (aPin !== bPin) return aPin - bPin;
    if (sortBy === 'project') {
      return (a.projectName || 'No Project').localeCompare(b.projectName || 'No Project');
    }
    if (sortBy === 'client') {
      const aClient = a.versions[0]?.client_name || a.versions[0]?.project_client || '';
      const bClient = b.versions[0]?.client_name || b.versions[0]?.project_client || '';
      return aClient.localeCompare(bClient);
    }
    if (sortBy === 'date-oldest') {
      const aDate = new Date(a.versions[0]?.created_at || 0).getTime();
      const bDate = new Date(b.versions[0]?.created_at || 0).getTime();
      return aDate - bDate;
    }
    if (sortBy === 'name-asc') {
      return (a.name || '').localeCompare(b.name || '');
    }
    if (sortBy === 'name-desc') {
      return (b.name || '').localeCompare(a.name || '');
    }
    if (sortBy === 'location') {
      const aLoc = a.versions[0]?.location || '';
      const bLoc = b.versions[0]?.location || '';
      return aLoc.localeCompare(bLoc);
    }
    if (sortBy === 'status') {
      const statusOrder: Record<string, number> = { draft: 0, submitted: 1, approved: 2, locked: 3 };
      const aStatus = statusOrder[a.versions[0]?.version_status || 'draft'] ?? 0;
      const bStatus = statusOrder[b.versions[0]?.version_status || 'draft'] ?? 0;
      return aStatus - bStatus;
    }
    // Default: date (newest first)
    const aDate = new Date(a.versions[0]?.created_at || 0).getTime();
    const bDate = new Date(b.versions[0]?.created_at || 0).getTime();
    return bDate - aDate;
  });

  const LayoutComponent = isSupplier ? SupplierLayout : Layout;

  const activeFilterCount =
    (statusFilter !== 'all' ? 1 : 0) + (dateFilter ? 1 : 0) + (sortBy !== 'date' ? 1 : 0) + (planSearch.trim() ? 1 : 0);
  const clearAllFilters = () => {
    setPlanSearch("");
    setSortBy('date');
    setStatusFilter('all');
    setDateFilter('');
  };
  const changeViewMode = (mode: 'list' | 'grid') => {
    setViewMode(mode);
    try { localStorage.setItem('sketch_plans_view', mode); } catch { /* ignore */ }
  };
  const toggleExpanded = (rootId: string) =>
    setExpandedRows(prev => ({ ...prev, [rootId]: !prev[rootId] }));

  // ---- Render helpers (all handlers are the original ones) ----
  const renderVersionControl = (group: PlanGroup, selectedId: string, selectedPlan: any) => {
    const label = `V${selectedPlan?.version_number || 1}`;
    if (group.versions.length > 1) {
      return (
        <Select
          value={selectedId}
          onValueChange={val => setSelectedVersions(prev => ({ ...prev, [group.rootId]: val }))}
        >
          <SelectTrigger
            className={`h-7 w-[68px] rounded-full px-2.5 text-xs font-bold gap-1 border-0 shadow-none focus:ring-1 focus:ring-blue-300 ${versionBadgeColor(selectedPlan.version_number || 1)}`}
            title="Switch version"
          >
            <SelectValue>{label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {group.versions.map(v => (
              <SelectItem key={v.id} value={v.id} className="text-xs">
                V{v.version_number || 1} — {v.version_status === 'approved' ? '✅' : v.is_locked ? '🔒' : '📝'}
                {v.version_status === 'approved' ? ' Approved' : v.is_locked ? ' Locked' : ' Draft'}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }
    return (
      <span className={`inline-flex h-7 w-[68px] items-center justify-center rounded-full text-xs font-bold ${versionBadgeColor(selectedPlan?.version_number || 1)}`}>
        {label}
      </span>
    );
  };

  const renderStatusBadge = (selectedPlan: any) => {
    const key = selectedPlan.is_locked ? 'locked' : (selectedPlan.version_status || 'draft');
    const style = VERSION_STATUS_STYLE[key] || VERSION_STATUS_STYLE.draft;
    return (
      <span className={`inline-flex h-7 w-[84px] items-center justify-center gap-1.5 rounded-full text-xs font-semibold capitalize ${style.badge}`}>
        <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
        {key}
      </span>
    );
  };

  const renderMeta = (selectedPlan: any) => (
    <>
      <span className="flex w-[116px] shrink-0 items-center gap-2 text-sm text-slate-700 whitespace-nowrap">
        <Calendar className="h-4 w-4 shrink-0 text-slate-500" />
        {formatPlanDate(selectedPlan.plan_date || selectedPlan.created_at)}
      </span>
    </>
  );

  const renderActions = (group: PlanGroup, selectedPlan: any, isGrid = false) => {
    const isPinned = pinnedPlans.includes(group.rootId);
    // Text labels collapse to icon-only on tablet widths to save room.
    const labelCls = isGrid ? "" : "hidden xl:inline";
    const btn = `h-9 gap-1.5 rounded-lg border-slate-200 bg-white ${isGrid ? "px-2.5" : "px-2.5 xl:px-3.5"} text-[13px] font-semibold text-slate-800 shadow-none hover:bg-slate-50`;
    // List view: New Version and Clone are compact icon buttons (the tooltip names them)
    const iconBtn = "h-9 w-9 shrink-0 p-0";
    return (
      <>
        {!isSupplier && (
          <Button
            variant="outline"
            className={`${btn} ${isGrid ? "" : iconBtn} border-blue-200 text-blue-600 hover:bg-blue-50 hover:text-blue-700`}
            onClick={() => handleCreateNewVersion(group)}
            disabled={creatingVersion === group.rootId}
            title="New Version — create a new version of this plan (copies all items)"
            aria-label="New Version"
          >
            {creatingVersion === group.rootId
              ? <RefreshCw className="h-4 w-4 animate-spin" />
              : <FilePlus2 className="h-4 w-4" />}
            {isGrid && <span>{creatingVersion === group.rootId ? 'Creating...' : 'New Version'}</span>}
          </Button>
        )}

        {!isSupplier && (
          <Button
            variant="outline"
            className={`${btn} ${isGrid ? "" : iconBtn}`}
            onClick={() => setCloneDialog({
              isOpen: true,
              sourceId: selectedPlan.id,
              name: `${selectedPlan.name} (Clone)`,
              projectId: selectedPlan.project_id || "none",
              versions: group.versions
            })}
            title="Clone — copy this plan as a new root plan"
            aria-label="Clone"
          >
            <Copy className="h-4 w-4" />
            {isGrid && <span>Clone</span>}
          </Button>
        )}

        <Button
          variant="outline"
          className={`${btn} border-slate-300`}
          onClick={() => setLocation(`/edit-sketch-plan/${selectedPlan.id}${isSupplier ? '?readOnly=true' : ''}`)}
          title={isSupplier ? 'View plan' : 'Open plan'}
        >
          <ExternalLink className="h-4 w-4" />
          <span className={labelCls}>{isSupplier ? 'View' : 'Open'}</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              className="h-9 w-9 shrink-0 rounded-lg border-slate-200 bg-white text-slate-600 shadow-none hover:bg-slate-50"
              title="More actions"
              aria-label="More actions"
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onSelect={() => togglePin(group.rootId)} className="cursor-pointer">
              <Star className={`mr-2 h-4 w-4 ${isPinned ? 'fill-amber-400 text-amber-500' : ''}`} />
              {isPinned ? 'Unpin plan' : 'Pin to top'}
            </DropdownMenuItem>
            {!isSupplier && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => deletePlan(selectedPlan.id)}
                  className="cursor-pointer text-red-600 focus:bg-red-50 focus:text-red-600"
                >
                  <Trash2 className="mr-2 h-4 w-4" /> Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </>
    );
  };

  const renderTitleBlock = (group: PlanGroup, selectedPlan: any, clamp: boolean, extra?: React.ReactNode) => {
    const isPinned = pinnedPlans.includes(group.rootId);
    const sub = [group.projectName, selectedPlan.location].filter(Boolean).join(" · ");
    return (
      <div className="min-w-0 flex-1">
        <p
          className={`flex items-center gap-1.5 text-[15px] font-bold leading-snug text-slate-900 ${clamp ? 'line-clamp-2' : 'truncate'}`}
          title={group.name}
        >
          <span className={clamp ? 'line-clamp-2' : 'truncate'}>{group.name}</span>
          {isPinned && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" aria-label="Pinned" />}
        </p>
        <p className="truncate text-sm text-slate-500" title={sub}>{sub}</p>
        {extra}
      </div>
    );
  };

  const renderPlanRow = (group: PlanGroup) => {
    const selectedId = selectedVersions[group.rootId] || group.versions[0]?.id;
    const selectedPlan = group.versions.find(v => v.id === selectedId) || group.versions[0];
    if (!selectedPlan) return null;
    const { Icon, tile } = planIconFor(group.rootId);
    const expanded = !!expandedRows[group.rootId];

    return (
      <div key={group.rootId} className="border-b border-slate-100 last:border-b-0">
        <div className="flex min-h-[64px] items-center gap-3 px-4 py-2 md:gap-4 md:px-5">
          <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tile}`}>
            <Icon className="h-5 w-5" />
          </div>

          <div className="min-w-0 flex-[2]">
            {renderTitleBlock(group, selectedPlan, true,
              /* Tablet-landscape (lg..xl): date tucks under the title to save width */
              <div className="mt-0.5 hidden items-center gap-3 text-xs text-slate-500 lg:flex xl:hidden">
                <span className="flex items-center gap-1"><Calendar className="h-3 w-3" />{formatPlanDate(selectedPlan.plan_date || selectedPlan.created_at)}</span>
              </div>
            )}
          </div>

          {/* Desktop (xl+): date column */}
          <div className="hidden xl:flex flex-1 min-w-[150px] items-center gap-4 border-l border-slate-200 pl-4">
            {renderMeta(selectedPlan)}
          </div>
          {/* Desktop / tablet-landscape: badges + actions on the same row */}
          <div className="hidden lg:flex flex-1 min-w-[164px] items-center gap-3">
            {renderVersionControl(group, selectedId, selectedPlan)}
            {renderStatusBadge(selectedPlan)}
          </div>
          <div className="hidden lg:flex shrink-0 items-center justify-end gap-2 lg:w-[168px] xl:w-[224px]">
            {renderActions(group, selectedPlan)}
          </div>

          {/* Mobile: badges + expander */}
          <div className="flex shrink-0 items-center gap-2 lg:hidden">
            {renderStatusBadge(selectedPlan)}
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 text-slate-500"
              onClick={() => toggleExpanded(group.rootId)}
              aria-expanded={expanded}
              aria-label={expanded ? "Hide details" : "Show details"}
            >
              <ChevronDown className={`h-5 w-5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
            </Button>
          </div>
        </div>

        {expanded && (
          <div className="space-y-3 border-t border-slate-100 bg-slate-50/60 px-4 py-3 lg:hidden">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {renderMeta(selectedPlan)}
              {renderVersionControl(group, selectedId, selectedPlan)}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {renderActions(group, selectedPlan, true)}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderPlanCard = (group: PlanGroup) => {
    const selectedId = selectedVersions[group.rootId] || group.versions[0]?.id;
    const selectedPlan = group.versions.find(v => v.id === selectedId) || group.versions[0];
    if (!selectedPlan) return null;
    const { Icon, tile } = planIconFor(group.rootId);
    return (
      <div key={group.rootId} className="flex flex-col gap-4 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
        <div className="flex items-start gap-3">
          <div className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl ${tile}`}>
            <Icon className="h-6 w-6" />
          </div>
          {renderTitleBlock(group, selectedPlan, true)}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {renderMeta(selectedPlan)}
        </div>
        <div className="flex items-center gap-2">
          {renderVersionControl(group, selectedId, selectedPlan)}
          {renderStatusBadge(selectedPlan)}
        </div>
        <div className="flex flex-nowrap items-center gap-1.5 border-t border-slate-100 pt-3 [&>button]:px-2">
          {renderActions(group, selectedPlan, true)}
        </div>
      </div>
    );
  };

  const fieldShell = "h-10 rounded-xl border border-slate-200 bg-white shadow-none";

  return (
    <LayoutComponent
      {...(isSupplier ? { shopName: shopInfo.name, shopLocation: shopInfo.location, shopApproved: true } : {})}
    >
      <div className={`space-y-5 ${isSupplier ? "p-4 md:p-8 max-w-7xl mx-auto" : "w-full max-w-none"}`}>
        {!isSupplier && <BoqTabBar active="sketch" />}

        {/* ===== Heading + top actions ===== */}
        <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex items-center gap-4 min-w-0">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 shadow-sm ring-1 ring-blue-100">
              <Layers className="h-7 w-7" />
            </div>
            <div className="min-w-0">
              <h1 className="text-2xl font-bold leading-tight tracking-tight text-slate-900">Sketch Plans</h1>
              <p className="text-sm text-slate-500">Manage and organize your plans efficiently</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 xl:flex-nowrap">
            {isAdmin && pendingRequests.length > 0 && (
              <Button variant="outline" className="relative h-10 gap-2 rounded-xl border-amber-400 text-amber-600 hover:bg-amber-50" onClick={() => setShowRequestsDialog(true)}>
                <AlertCircle className="w-4 h-4" /> Edit Requests
                <Badge variant="secondary" className="bg-amber-100 text-amber-700 ml-1">{pendingRequests.length}</Badge>
              </Button>
            )}
            {!isSupplier && (
              <>
                <Button
                  variant={showTasksMode ? "default" : "outline"}
                  size="icon"
                  onClick={() => setShowTasksMode(!showTasksMode)}
                  className={`relative h-10 w-10 rounded-xl shadow-none ${showTasksMode ? 'bg-blue-600 text-white hover:bg-blue-700' : 'border-slate-200 bg-white text-slate-600'}`}
                  title="Assigned Tasks"
                >
                  <Check className="w-4 h-4" />
                  {assignedTasks.filter(t => t.user_task_status !== 'completed').length > 0 && (
                    <Badge className="absolute -top-2 -right-2 px-1.5 min-w-[20px] h-5 flex items-center justify-center bg-red-500 text-[10px]">{assignedTasks.filter(t => t.user_task_status !== 'completed').length}</Badge>
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => setLocation("/sketch-templates")}
                  className="h-10 w-10 rounded-xl border-slate-200 bg-white text-slate-600 shadow-none"
                  title="Manage Templates"
                >
                  <Layers className="w-4 h-4" />
                </Button>
              </>
            )}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className={`${fieldShell} gap-2 px-4 font-semibold text-slate-800 hover:bg-slate-50`}>
                  <Filter className="h-4 w-4" />
                  Filters
                  {activeFilterCount > 0 && (
                    <span className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] font-bold text-white">{activeFilterCount}</span>
                  )}
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuCheckboxItem
                  checked={statusFilter === 'pinned'}
                  onCheckedChange={(c) => setStatusFilter(c ? 'pinned' : 'all')}
                  disabled={pinnedPlans.length === 0 && statusFilter !== 'pinned'}
                >
                  Pinned only
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={clearAllFilters} className="cursor-pointer" disabled={activeFilterCount === 0}>
                  <X className="mr-2 h-4 w-4" /> Clear all filters
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              onClick={() => setLocation("/create-sketch-plan")}
              className="h-10 gap-2 rounded-xl bg-blue-600 px-5 font-semibold text-white shadow-md shadow-blue-600/20 hover:bg-blue-700"
              title="Create New Plan"
            >
              <Plus className="h-4 w-4" /> Create Plan
            </Button>
          </div>
        </div>

        {/* ===== Filter / sort toolbar ===== */}
        <div className="rounded-2xl border border-slate-200/70 bg-white px-4 py-3 shadow-sm">
          <div className={`flex flex-wrap items-center gap-y-3 ${isSupplier ? "gap-x-3" : "gap-x-4"}`}>
            <div className={`relative w-full ${isSupplier ? "sm:w-auto sm:min-w-[150px] sm:flex-1" : "sm:w-[300px]"}`}>
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={planSearch}
                onChange={(e) => setPlanSearch(e.target.value)}
                placeholder="Search plans by name, location, project..."
                className={`${fieldShell} w-full pl-10 pr-3 text-sm text-slate-800 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-300`}
              />
            </div>
            <div className="flex items-center gap-2.5">
              <ArrowUpDown className="h-4 w-4 text-slate-500" />
              <span className="text-sm font-medium text-slate-600">Sort by:</span>
              <Select value={sortBy} onValueChange={(v: any) => setSortBy(v)}>
                <SelectTrigger className={`${fieldShell} ${isSupplier ? "w-[145px] 2xl:w-[170px]" : "w-[170px]"} text-sm font-semibold text-slate-900`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="date" className="text-sm">Date (Newest)</SelectItem>
                  <SelectItem value="date-oldest" className="text-sm">Date (Oldest)</SelectItem>
                  <SelectItem value="name-asc" className="text-sm">Plan Name (A-Z)</SelectItem>
                  <SelectItem value="name-desc" className="text-sm">Plan Name (Z-A)</SelectItem>
                  <SelectItem value="project" className="text-sm">Project Name</SelectItem>
                  <SelectItem value="client" className="text-sm">Client Name</SelectItem>
                  <SelectItem value="location" className="text-sm">Location</SelectItem>
                  <SelectItem value="status" className="text-sm">Status</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <span className="hidden h-8 w-px bg-slate-200 xl:block" />

            <div className="flex items-center gap-2.5">
              <span className="text-sm font-medium text-slate-600">Status:</span>
              <Select value={statusFilter} onValueChange={(v: any) => setStatusFilter(v)}>
                <SelectTrigger className={`${fieldShell} ${isSupplier ? "w-[130px] 2xl:w-[150px]" : "w-[150px]"} text-sm font-semibold text-slate-900`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="text-sm">All Statuses</SelectItem>
                  <SelectItem value="draft" className="text-sm">📝 Draft</SelectItem>
                  <SelectItem value="approved" className="text-sm">✅ Approved</SelectItem>
                  <SelectItem value="locked" className="text-sm">🔒 Locked</SelectItem>
                  {pinnedPlans.length > 0 && (
                    <SelectItem value="pinned" className="text-sm text-amber-600 font-semibold">⭐ Pinned Only</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>

            <span className="hidden h-8 w-px bg-slate-200 xl:block" />

            <div className="flex items-center gap-2.5">
              <span className="text-sm font-medium text-slate-600">Date Range:</span>
              <div className={`${fieldShell} flex items-center gap-2 px-3 focus-within:ring-2 focus-within:ring-blue-300`}>
                <Calendar className="h-4 w-4 shrink-0 text-slate-600" />
                <input
                  type="date"
                  value={dateFilter}
                  onChange={(e) => setDateFilter(e.target.value)}
                  className="h-full bg-transparent text-sm font-medium text-slate-800 focus:outline-none"
                />
                {dateFilter && (
                  <button onClick={() => setDateFilter('')} className="text-slate-400 hover:text-red-600" title="Clear date" aria-label="Clear date">
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="ml-auto flex items-center gap-1 rounded-xl bg-slate-50 p-1">
              <button
                onClick={() => changeViewMode('list')}
                className={`flex h-9 w-11 items-center justify-center rounded-lg transition-colors ${viewMode === 'list' ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
                title="List view"
                aria-label="List view"
                aria-pressed={viewMode === 'list'}
              >
                <List className="h-[18px] w-[18px]" />
              </button>
              <button
                onClick={() => changeViewMode('grid')}
                className={`flex h-9 w-11 items-center justify-center rounded-lg transition-colors ${viewMode === 'grid' ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
                title="Grid view"
                aria-label="Grid view"
                aria-pressed={viewMode === 'grid'}
              >
                <LayoutGrid className="h-[18px] w-[18px]" />
              </button>
            </div>
          </div>
        </div>

        {/* ===== Content ===== */}
        <div>
          {loading || loadingTasks ? (
            <div className="py-20 text-center text-muted-foreground italic">Loading...</div>
          ) : showTasksMode ? (
            <div className="space-y-4">
              {assignedTasks.length === 0 ? (
                <div className="py-20 border border-dashed rounded-xl text-center text-muted-foreground">No tasks assigned to you.</div>
              ) : (
                assignedTasks.map((task) => (
                  <Card key={task.id} className={`border rounded-xl shadow-sm overflow-hidden ${task.user_task_status === 'completed' ? 'opacity-70 bg-slate-50' : 'bg-white'}`}>
                    <CardHeader className="py-3 px-4 bg-slate-50/50 border-b flex flex-row items-center justify-between">
                      <div>
                        <CardTitle className="text-sm font-bold flex items-center gap-2">
                          {task.user_task_status === 'completed' ? <Check className="w-4 h-4 text-green-500" /> : <Layers className="w-4 h-4 text-indigo-500" />}
                          {task.item_name}
                        </CardTitle>
                        <p className="text-[11px] text-slate-500 font-medium">Plan: <span className="text-indigo-600">{task.plan_name}</span></p>
                      </div>
                      <div className="flex items-center gap-2">
                        {task.user_task_status !== 'completed' ? (
                          <Button
                            size="sm"
                            className="h-7 text-[10px] bg-green-600 hover:bg-green-700 text-white font-bold"
                            onClick={() => updateTaskStatus(task.id, 'completed')}
                          >
                            Mark as Complete
                          </Button>
                        ) : (
                          <Badge className="bg-green-100 text-green-700 border-green-200">Completed</Badge>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-[10px]"
                          onClick={() => setLocation(`/edit-sketch-plan/${task.plan_id}`)}
                        >
                          View Plan
                        </Button>
                      </div>
                    </CardHeader>
                    <CardContent className="p-4">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                        <div>
                          <p className="text-[10px] uppercase font-bold text-slate-400">Dimensions</p>
                          <p className="text-xs font-medium">
                            {task.length || 0} x {task.width || 0} x {task.height || 0} {task.unit}
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] uppercase font-bold text-slate-400">Quantity</p>
                          <p className="text-xs font-bold text-indigo-600">{task.qty} {task.unit}</p>
                        </div>
                        {task.description && (
                          <div className="col-span-2">
                            <p className="text-[10px] uppercase font-bold text-slate-400">Notes/Instructions</p>
                            <p className="text-xs italic text-slate-600">"{task.description}"</p>
                          </div>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))
              )}
            </div>
          ) : filteredGroups.length === 0 ? (
            <div className="py-20 border border-dashed border-slate-300 rounded-2xl bg-white text-center text-muted-foreground">No matching plans found.</div>
          ) : viewMode === 'grid' ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {filteredGroups.map(renderPlanCard)}
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-slate-200/70 bg-white shadow-sm">
              <div className="hidden lg:flex items-center gap-3 md:gap-4 border-b border-slate-200 bg-slate-50/80 px-4 py-2.5 md:px-5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <div className="w-10 shrink-0" />
                <div className="min-w-0 flex-[2]">Plan · Project · Location</div>
                <div className="hidden xl:flex flex-1 min-w-[150px] items-center gap-4 border-l border-transparent pl-4">
                  <span className="w-[116px]">Date</span>
                </div>
                <div className="flex flex-1 min-w-[164px] items-center gap-3">
                  <span className="w-[68px] text-center">Version</span>
                  <span className="w-[84px] text-center">Status</span>
                </div>
                <div className="shrink-0 text-right lg:w-[168px] xl:w-[224px]">Actions</div>
              </div>
              {filteredGroups.map(renderPlanRow)}
            </div>
          )}
        </div>
      </div>

      <Dialog open={showRequestsDialog} onOpenChange={setShowRequestsDialog}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Pending Edit Requests</DialogTitle>
            <DialogDescription>Review and approve edit requests for locked sketch plans.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-2">
            {pendingRequests.length === 0 ? (
              <p className="text-sm text-muted-foreground italic">No pending requests at this time.</p>
            ) : (
              pendingRequests.map(req => (
                <Card key={req.id} className="border-amber-200 bg-amber-50/50">
                  <CardHeader className="py-3 px-4 flex flex-row items-center justify-between">
                    <div>
                      <CardTitle className="text-base flex items-center gap-2 tracking-tight">
                        <Lock className="w-4 h-4 text-amber-500" />
                        {req.name}
                      </CardTitle>
                      {req.project_name && <p className="text-xs text-muted-foreground mt-0.5 font-medium">Project: {req.project_name}</p>}
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" className="border-red-200 text-red-600 hover:bg-red-50 h-8" onClick={() => handleEditRequest(req.id, 'reject')}>
                        <X className="w-4 h-4 mr-1" /> Reject
                      </Button>
                      <Button size="sm" className="bg-green-600 hover:bg-green-700 text-white h-8" onClick={() => handleEditRequest(req.id, 'approve')}>
                        <Check className="w-4 h-4 mr-1" /> Approve
                      </Button>
                    </div>
                  </CardHeader>
                </Card>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      {deleteConfirm && (
        <DeleteConfirmationDialog
          isOpen={!!deleteConfirm}
          onOpenChange={(open) => !open && setDeleteConfirm(null)}
          onConfirm={confirmDelete}
          itemName={deleteConfirm.name}
          title="Delete Sketch Plan?"
        />
      )}

      {/* Clone Plan Dialog */}
      <Dialog open={!!cloneDialog?.isOpen} onOpenChange={(open) => !open && setCloneDialog(null)}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Copy className="w-5 h-5 text-amber-500" />
              Clone Sketch Plan
            </DialogTitle>
            <DialogDescription>
              Create a new standalone copy of this plan. You can change the name and project.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="clone-name">Plan Name</Label>
              <Input
                id="clone-name"
                value={cloneDialog?.name || ""}
                onChange={(e) => setCloneDialog(prev => prev ? { ...prev, name: e.target.value } : null)}
                placeholder="Enter new plan name..."
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="clone-version">Source Version</Label>
              <Select
                value={cloneDialog?.sourceId || ""}
                onValueChange={(val) => setCloneDialog(prev => prev ? { ...prev, sourceId: val } : null)}
              >
                <SelectTrigger id="clone-version">
                  <SelectValue placeholder="Select version to clone" />
                </SelectTrigger>
                <SelectContent className="max-h-[200px] overflow-y-auto">
                  {cloneDialog?.versions?.map((v: any) => (
                    <SelectItem key={v.id} value={v.id}>
                      Version {v.version_number} ({v.version_status || 'Draft'})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="clone-project">Target Project</Label>
              <Select
                value={cloneDialog?.projectId || "none"}
                onValueChange={(val) => setCloneDialog(prev => prev ? { ...prev, projectId: val } : null)}
              >
                <SelectTrigger id="clone-project">
                  <SelectValue placeholder="Select a project" />
                </SelectTrigger>
                <SelectContent className="max-h-[300px] overflow-y-auto">
                  <SelectItem value="none">No Project</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCloneDialog(null)} disabled={isCloning}>Cancel</Button>
            <Button
              className="bg-amber-600 hover:bg-amber-700 text-white"
              onClick={handleClonePlan}
              disabled={isCloning || !cloneDialog?.name}
            >
              {isCloning ? "Cloning..." : "Confirm Clone"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </LayoutComponent>
  );
}