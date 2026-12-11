import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Check, ChevronDown, Copy, Loader2, Minus, Plus, Save, Search,
  ShieldCheck, Trash2, UserMinus, UserPlus, Users, Undo2, X,
} from "lucide-react";
import { Layout } from "@/components/layout/Layout";
import OverviewTabBar from "@/components/OverviewTabBar";
import { ALL_SIDEBAR_MODULES, PERMISSION_GROUPS } from "@/lib/permissions";

/**
 * Roles & Permissions (Zoho-Books style).
 * Left: roles.  Right: permission grid + users of the selected role.
 * Saving a role / assigning users updates the existing per-user sidebar access on the server.
 *
 * UI-only styling lives in this file (page-specific classes, no shared component changes).
 */

type Action = "view" | "create" | "edit" | "delete" | "approve";
type Perm = Record<Action, boolean>;
type PermMap = Record<string, Perm>;
type Tri = "none" | "some" | "all";

/** Single selected-checkbox colour used everywhere on this page. */
const CHECK_ON = "bg-[#2563EB] border-[#2563EB]";

const ACTIONS: { key: Action; label: string; on: string }[] = [
  { key: "view", label: "View", on: CHECK_ON },
  { key: "create", label: "Create", on: CHECK_ON },
  { key: "edit", label: "Edit", on: CHECK_ON },
  { key: "delete", label: "Delete", on: CHECK_ON },
  { key: "approve", label: "Approve", on: CHECK_ON },
];

/** Shared grid template so header, group rows and module rows line up exactly. */
const GRID = "grid grid-cols-[minmax(0,1fr)_repeat(5,84px)] items-center";

interface RoleRow { id: string; name: string; description: string | null; user_count: number; module_count: number }
interface UserRow { id: string; username: string; role: string; full_name: string | null; role_id?: string | null; role_name?: string | null }

const LABELS: Record<string, string> = Object.fromEntries(ALL_SIDEBAR_MODULES.map((m) => [m.key, m.label]));
const emptyPerm = (): Perm => ({ view: false, create: false, edit: false, delete: false, approve: false });
const full = (): Perm => ({ view: true, create: true, edit: true, delete: true, approve: true });
const viewOnly = (): Perm => ({ ...emptyPerm(), view: true });

const initials = (s: string) => s.trim().split(/\s+/).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("") || "?";

/** Compact tick box that supports an "indeterminate" state. */
function Tick({ state, onChange, on, title }: { state: Tri; onChange: (v: boolean) => void; on: string; title?: string; small?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "all" ? true : state === "some" ? "mixed" : false}
      title={title}
      onClick={() => onChange(state !== "all")}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/40 ${state === "none" ? "border-slate-300 bg-white hover:border-[#2563EB]" : `${on} text-white`
        }`}
    >
      {state === "all" && <Check className="h-3 w-3" strokeWidth={3} />}
      {state === "some" && <Minus className="h-3 w-3" strokeWidth={3} />}
    </button>
  );
}

export default function RolesPermissions() {
  const { toast } = useToast();

  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [loadingRoles, setLoadingRoles] = useState(true);
  const [roleSearch, setRoleSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [detailLoading, setDetailLoading] = useState(false);
  const [roleName, setRoleName] = useState("");
  const [roleDesc, setRoleDesc] = useState("");
  const [perms, setPerms] = useState<PermMap>({});
  const [members, setMembers] = useState<UserRow[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const [moduleSearch, setModuleSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");

  const [assignOpen, setAssignOpen] = useState(false);
  const [allUsers, setAllUsers] = useState<UserRow[]>([]);
  const [userSearch, setUserSearch] = useState("");
  const [picked, setPicked] = useState<string[]>([]);

  const [deleteOpen, setDeleteOpen] = useState(false);

  const fail = (description: string) => toast({ title: "Error", description, variant: "destructive" });
  const readMsg = async (res: Response, fallback: string) => {
    try { return (await res.json())?.message || fallback; } catch { return fallback; }
  };

  const loadRoles = useCallback(async () => {
    setLoadingRoles(true);
    try {
      const res = await apiFetch("/api/access-roles");
      if (!res.ok) throw new Error();
      setRoles((await res.json()).roles || []);
    } catch { fail("Failed to load roles"); }
    finally { setLoadingRoles(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadRole = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const res = await apiFetch(`/api/access-roles/${id}`);
      if (!res.ok) throw new Error();
      const d = await res.json();
      setRoleName(d.role.name || "");
      setRoleDesc(d.role.description || "");
      const map: PermMap = {};
      for (const [k, v] of Object.entries<any>(d.permissions || {})) map[k] = { ...emptyPerm(), ...v };
      setPerms(map);
      setMembers(d.users || []);
      setDirty(false);
    } catch { fail("Failed to load role"); }
    finally { setDetailLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { loadRoles(); }, [loadRoles]);
  useEffect(() => { if (selectedId) loadRole(selectedId); }, [selectedId, loadRole]);

  // ---------- grid helpers ----------
  const get = (key: string): Perm => perms[key] || emptyPerm();
  const normalise = (cur: Perm, action: Action, value: boolean): Perm => {
    const n = { ...cur, [action]: value } as Perm;
    if (action !== "view" && value) n.view = true;                       // any action needs the page
    if (action === "view" && !value) { n.create = n.edit = n.delete = n.approve = false; }
    return n;
  };
  const setCell = (key: string, action: Action, value: boolean) => {
    setPerms((p) => ({ ...p, [key]: normalise(p[key] || emptyPerm(), action, value) }));
    setDirty(true);
  };
  const setColumn = (keys: string[], action: Action, value: boolean) => {
    setPerms((p) => {
      const next = { ...p };
      for (const k of keys) next[k] = normalise(next[k] || emptyPerm(), action, value);
      return next;
    });
    setDirty(true);
  };
  const setPreset = (keys: string[], preset: "none" | "view" | "full") => {
    setPerms((p) => {
      const next = { ...p };
      for (const k of keys) next[k] = preset === "full" ? full() : preset === "view" ? viewOnly() : emptyPerm();
      return next;
    });
    setDirty(true);
  };
  const tri = (keys: string[], a: Action): Tri => {
    const n = keys.filter((k) => get(k)[a]).length;
    return n === 0 ? "none" : n === keys.length ? "all" : "some";
  };
  const rowTri = (k: string): Tri => {
    const n = ACTIONS.filter((a) => get(k)[a.key]).length;
    return n === 0 ? "none" : n === ACTIONS.length ? "all" : "some";
  };

  const allKeys = useMemo(() => PERMISSION_GROUPS.flatMap((g) => g.keys), []);
  const visibleCount = allKeys.filter((k) => get(k).view).length;
  const q = moduleSearch.trim().toLowerCase();
  const matches = (k: string) => !q || (LABELS[k] || k).toLowerCase().includes(q) || k.includes(q);

  const toggleGroup = (name: string) =>
    setCollapsed((s) => { const n = new Set(s); n.has(name) ? n.delete(name) : n.add(name); return n; });

  // ---------- actions ----------
  const createRole = async () => {
    const name = newName.trim();
    if (!name) return fail("Role name is required");
    const res = await apiFetch("/api/access-roles", { method: "POST", body: JSON.stringify({ name, description: newDesc }) });
    if (!res.ok) return fail(await readMsg(res, "Failed to create role"));
    const d = await res.json();
    setNewOpen(false); setNewName(""); setNewDesc("");
    await loadRoles();
    setSelectedId(d.role.id);
    toast({ title: "Role created", description: "Now tick the permissions and save." });
  };

  const saveRole = async () => {
    if (!selectedId) return;
    if (!roleName.trim()) return fail("Role name is required");
    setSaving(true);
    try {
      const res = await apiFetch(`/api/access-roles/${selectedId}`, {
        method: "PUT",
        body: JSON.stringify({ name: roleName, description: roleDesc, permissions: perms }),
      });
      if (!res.ok) return fail(await readMsg(res, "Failed to save role"));
      setDirty(false);
      await loadRoles();
      toast({ title: "Saved", description: members.length ? `Access updated for ${members.length} user(s). They see it after a page refresh.` : "Role saved." });
    } finally { setSaving(false); }
  };

  const cloneRole = async () => {
    if (!selectedId) return;
    const res = await apiFetch(`/api/access-roles/${selectedId}/clone`, { method: "POST", body: JSON.stringify({ name: `${roleName} (Copy)` }) });
    if (!res.ok) return fail(await readMsg(res, "Failed to clone role"));
    const d = await res.json();
    await loadRoles();
    setSelectedId(d.role.id);
    toast({ title: "Role cloned" });
  };

  const deleteRole = async () => {
    if (!selectedId) return;
    const res = await apiFetch(`/api/access-roles/${selectedId}`, { method: "DELETE" });
    if (!res.ok) return fail(await readMsg(res, "Failed to delete role"));
    setDeleteOpen(false); setSelectedId(null); setMembers([]); setPerms({});
    await loadRoles();
    toast({ title: "Role deleted", description: "Its users are back to their normal access." });
  };

  const openAssign = async () => {
    setAssignOpen(true); setPicked([]); setUserSearch("");
    const res = await apiFetch("/api/access-roles/users");
    if (!res.ok) return fail("Failed to load users");
    setAllUsers((await res.json()).users || []);
  };

  const assign = async () => {
    if (!selectedId || picked.length === 0) return;
    const res = await apiFetch(`/api/access-roles/${selectedId}/assign`, { method: "POST", body: JSON.stringify({ userIds: picked }) });
    if (!res.ok) return fail(await readMsg(res, "Failed to assign users"));
    setAssignOpen(false);
    await Promise.all([loadRole(selectedId), loadRoles()]);
    toast({ title: "Users added", description: "They see the new access after a page refresh." });
  };

  const unassign = async (userId: string) => {
    if (!selectedId) return;
    const res = await apiFetch(`/api/access-roles/${selectedId}/unassign`, { method: "POST", body: JSON.stringify({ userIds: [userId] }) });
    if (!res.ok) return fail(await readMsg(res, "Failed to remove user"));
    await Promise.all([loadRole(selectedId), loadRoles()]);
    toast({ title: "User removed from role" });
  };

  const filteredRoles = roles.filter((r) => !roleSearch.trim() || r.name.toLowerCase().includes(roleSearch.trim().toLowerCase()));
  const filteredUsers = allUsers.filter((u) => {
    const s = userSearch.trim().toLowerCase();
    return !s || u.username.toLowerCase().includes(s) || (u.full_name || "").toLowerCase().includes(s) || u.role.toLowerCase().includes(s);
  });

  // ---------- page-specific style tokens (UI only) ----------
  const btnOutline = "h-8 rounded-md border-[#E5E7EB] bg-white px-3 text-[13px] font-medium text-[#202124] shadow-none hover:bg-[#F8F9FB]";
  const btnPrimary = "h-8 rounded-md bg-[#2563EB] px-3 text-[13px] font-medium text-white shadow-none hover:bg-[#1D4ED8]";
  const tabTrigger =
    "rounded-none border-b-2 border-transparent bg-transparent px-1 pb-2.5 pt-1 text-[13px] font-medium text-[#64748B] shadow-none " +
    "hover:text-[#202124] data-[state=active]:border-[#2563EB] data-[state=active]:bg-transparent data-[state=active]:text-[#2563EB] data-[state=active]:shadow-none";

  return (
    <Layout>
      <div className="pb-24">
        <OverviewTabBar active="access-control" />

        {/* HEADER */}
        <div className="sticky top-0 z-10 border-b border-[#E5E7EB] bg-white px-6 py-4 -mx-4 md:-mx-8">
          <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-[#202124]">Roles &amp; Permissions</h1>
              <p className="mt-0.5 text-[13px] text-[#64748B]">Create a role, choose what it can do, then add users to it.</p>
            </div>
            <Link href="/admin/access-control" className="text-[13px] text-[#64748B] hover:text-[#2563EB] underline-offset-2 hover:underline">Per-user access →</Link>
          </div>
        </div>

        <div className="max-w-7xl mx-auto mt-5 grid grid-cols-1 lg:grid-cols-[minmax(260px,1fr)_3fr] gap-5 items-start">
          {/* ROLES LIST */}
          <div className="rounded-lg border border-[#E5E7EB] bg-white lg:sticky lg:top-24">
            <div className="p-4 pb-3 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-baseline gap-2">
                  <h2 className="text-sm font-semibold text-[#202124]">Roles</h2>
                  <span className="rounded-full bg-[#F1F3F6] px-2 py-px text-[11px] font-medium text-[#64748B]">{roles.length}</span>
                </div>
                <Button onClick={() => setNewOpen(true)} className={btnPrimary}><Plus className="h-3.5 w-3.5 mr-1" /> New Role</Button>
              </div>
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <Input value={roleSearch} onChange={(e) => setRoleSearch(e.target.value)} placeholder="Search roles…" className="h-9 rounded-md border-[#E5E7EB] bg-white pl-8 text-[13px] shadow-none focus-visible:ring-1 focus-visible:ring-[#2563EB]" />
              </div>
            </div>
            <div className="border-t border-[#E5E7EB] p-2 max-h-[60vh] overflow-y-auto">
              {loadingRoles ? (
                <div className="space-y-1.5 p-1">{[...Array(4)].map((_, i) => <div key={i} className="h-12 bg-[#F1F3F6] animate-pulse rounded-md" />)}</div>
              ) : filteredRoles.length === 0 ? (
                <div className="px-4 py-8 text-center">
                  <ShieldCheck className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                  <p className="text-sm font-medium text-[#202124]">{roles.length === 0 ? "No roles yet" : "No match"}</p>
                  {roles.length === 0 && <p className="text-xs text-[#64748B] mt-1">Click <b>New Role</b> to create your first one.</p>}
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredRoles.map((r) => {
                    const active = selectedId === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => setSelectedId(r.id)}
                        className={`w-full rounded-md border px-3 py-2 text-left transition-colors ${active ? "bg-[#EFF6FF] border-[#BFDBFE]" : "border-transparent hover:bg-[#F8F9FB]"
                          }`}
                      >
                        <div className={`text-[13px] font-medium truncate ${active ? "text-[#2563EB]" : "text-[#202124]"}`}>{r.name}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#64748B]">
                          <Users className="h-3 w-3" />
                          <span>{r.user_count} {r.user_count === 1 ? "user" : "users"}</span>
                          <span className="text-slate-300">·</span>
                          <span>{r.module_count} pages</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* ROLE DETAIL */}
          <div className="rounded-lg border border-[#E5E7EB] bg-white overflow-hidden min-h-[360px]">
            {!selectedId ? (
              <div className="py-20 px-6 text-center">
                <ShieldCheck className="mx-auto mb-3 h-9 w-9 text-slate-300" />
                <h3 className="text-sm font-semibold text-[#202124]">Select a role to manage its access</h3>
                <p className="mt-1 text-[13px] text-[#64748B]">Or create a new role. You can tick permissions in a few clicks.</p>
                <Button className={`mt-4 ${btnPrimary}`} onClick={() => setNewOpen(true)}><Plus className="h-3.5 w-3.5 mr-1" /> New Role</Button>
              </div>
            ) : detailLoading ? (
              <div className="py-24 flex justify-center"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>
            ) : (
              <>
                {/* Role header */}
                <div className="px-5 pt-4 pb-3 border-b border-[#E5E7EB] bg-white">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="grid gap-1 flex-1 min-w-[260px] max-w-xl">
                      <Input
                        value={roleName}
                        onChange={(e) => { setRoleName(e.target.value); setDirty(true); }}
                        placeholder="Role name"
                        className="h-9 rounded-md border-transparent bg-transparent px-2 text-base font-semibold text-[#202124] shadow-none hover:border-[#E5E7EB] focus:bg-white focus:border-[#2563EB]"
                      />
                      <Input
                        value={roleDesc}
                        onChange={(e) => { setRoleDesc(e.target.value); setDirty(true); }}
                        placeholder="Add a short description (optional)"
                        className="h-8 rounded-md border-transparent bg-transparent px-2 text-[13px] text-[#64748B] shadow-none hover:border-[#E5E7EB] focus:bg-white focus:border-[#2563EB]"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" className={btnOutline} onClick={cloneRole}><Copy className="h-3.5 w-3.5 mr-1.5" /> Clone</Button>
                      <Button variant="outline" size="sm" className="h-8 rounded-md border-[#E5E7EB] bg-white px-3 text-[13px] font-medium text-rose-600 shadow-none hover:bg-rose-50 hover:text-rose-700" onClick={() => setDeleteOpen(true)}>
                        <Trash2 className="h-3.5 w-3.5 mr-1.5" /> Delete
                      </Button>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-1.5 rounded-md bg-[#F8F9FB] px-3 py-2 text-[12px] text-[#64748B]">
                    <span>Pages visible: <b className="text-[#202124] font-semibold">{visibleCount}</b> / {allKeys.length}</span>
                    <span>Users in role: <b className="text-[#202124] font-semibold">{members.length}</b></span>
                    <span className="flex items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 rounded-full ${dirty ? "bg-amber-500" : "bg-emerald-500"}`} />
                      <span className={dirty ? "text-amber-700 font-medium" : "text-[#64748B]"}>{dirty ? "Unsaved changes" : "All changes saved"}</span>
                    </span>
                  </div>
                </div>

                <div className="px-5 pb-5 pt-3">
                  <Tabs defaultValue="permissions">
                    <TabsList className="h-auto w-full justify-start gap-6 rounded-none border-b border-[#E5E7EB] bg-transparent p-0">
                      <TabsTrigger value="permissions" className={tabTrigger}>Permissions</TabsTrigger>
                      <TabsTrigger value="users" className={tabTrigger}>
                        Users
                        <span className="ml-1.5 rounded-full bg-[#F1F3F6] px-1.5 text-[11px] font-medium text-[#64748B]">{members.length}</span>
                      </TabsTrigger>
                    </TabsList>

                    {/* PERMISSIONS */}
                    <TabsContent value="permissions" className="mt-4 space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative flex-1 min-w-[220px] max-w-xs">
                          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                          <Input value={moduleSearch} onChange={(e) => setModuleSearch(e.target.value)} placeholder="Search modules…" className="h-8 rounded-md border-[#E5E7EB] bg-white pl-8 text-[13px] shadow-none focus-visible:ring-1 focus-visible:ring-[#2563EB]" />
                        </div>
                        <div className="flex flex-wrap items-center gap-2 ml-auto">
                          <Button variant="outline" size="sm" className={btnOutline} onClick={() => setPreset(allKeys, "full")}>Full access</Button>
                          <Button variant="outline" size="sm" className={btnOutline} onClick={() => setPreset(allKeys, "view")}>View only</Button>
                          <Button variant="outline" size="sm" className={btnOutline} onClick={() => setPreset(allKeys, "none")}>Clear all</Button>
                          <Button variant="ghost" size="sm" className="h-8 rounded-md px-3 text-[13px] font-medium text-[#2563EB] hover:bg-[#EFF6FF] hover:text-[#1D4ED8]" onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(PERMISSION_GROUPS.map((g) => g.section)))}>
                            {collapsed.size ? "Expand all" : "Collapse all"}
                          </Button>
                        </div>
                      </div>

                      {/* Scrollable matrix so the column header can stay sticky */}
                      <div className="rounded-md border border-[#E5E7EB] overflow-auto max-h-[calc(100vh-320px)] min-h-[320px]">
                        <div className="min-w-[620px]">
                          {/* column header */}
                          <div className={`${GRID} sticky top-0 z-10 bg-[#F8F9FB] border-b border-[#E5E7EB] px-4 py-2`}>
                            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">Module</div>
                            {ACTIONS.map((a) => (
                              <div key={a.key} className="flex flex-col items-center gap-1.5">
                                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">{a.label}</span>
                                <Tick state={tri(allKeys, a.key)} on={a.on} small onChange={(v) => setColumn(allKeys, a.key, v)} title={`${a.label}: all modules`} />
                              </div>
                            ))}
                          </div>

                          {PERMISSION_GROUPS.map((g) => {
                            const keys = g.keys.filter(matches);
                            if (keys.length === 0) return null;
                            const isOpen = q ? true : !collapsed.has(g.section);
                            const on = g.keys.filter((k) => get(k).view).length;
                            return (
                              <div key={g.section} className="border-b border-[#E5E7EB] last:border-b-0">
                                <div className={`${GRID} bg-[#F1F3F6] px-4 py-2`}>
                                  <button type="button" onClick={() => toggleGroup(g.section)} className="flex items-center gap-2 text-left min-w-0">
                                    <ChevronDown className={`h-4 w-4 shrink-0 text-[#64748B] transition-transform ${isOpen ? "" : "-rotate-90"}`} />
                                    <span className="text-[13px] font-semibold text-[#202124] truncate">{g.section}</span>
                                    <span className={`rounded-full px-1.5 py-px text-[10px] font-semibold ${on ? "bg-[#EFF6FF] text-[#2563EB]" : "bg-white text-[#64748B] border border-[#E5E7EB]"}`}>{on}/{g.keys.length}</span>
                                  </button>
                                  {ACTIONS.map((a) => (
                                    <div key={a.key} className="flex justify-center">
                                      <Tick state={tri(g.keys, a.key)} on={a.on} small onChange={(v) => setColumn(g.keys, a.key, v)} title={`${a.label}: whole ${g.section}`} />
                                    </div>
                                  ))}
                                </div>
                                {isOpen && keys.map((k) => (
                                  <div key={k} className={`${GRID} px-4 py-2 border-t border-[#EEF0F3] bg-white hover:bg-[#F8F9FB]`}>
                                    <div className="flex items-center gap-2.5 pl-6 min-w-0">
                                      <Tick state={rowTri(k)} on={CHECK_ON} small onChange={(v) => setPreset([k], v ? "full" : "none")} title="Select / clear the whole row" />
                                      <span className="text-[13px] text-[#202124] truncate">{LABELS[k] || k}</span>
                                    </div>
                                    {ACTIONS.map((a) => (
                                      <div key={a.key} className="flex justify-center">
                                        <Tick state={get(k)[a.key] ? "all" : "none"} on={a.on} onChange={(v) => setCell(k, a.key, v)} title={`${a.label} – ${LABELS[k] || k}`} />
                                      </div>
                                    ))}
                                  </div>
                                ))}
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <p className="text-xs text-[#64748B]">
                        <b>View</b> decides whether the page shows in the sidebar. Create, Edit, Delete and Approve are saved with the role and
                        start working in each screen as it is connected to them. Ticking any action also ticks View.
                      </p>
                    </TabsContent>

                    {/* USERS */}
                    <TabsContent value="users" className="mt-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <p className="text-[13px] text-[#64748B]">People who currently have this role.</p>
                        <Button size="sm" className={btnPrimary} onClick={openAssign}><UserPlus className="h-3.5 w-3.5 mr-1.5" /> Add Users</Button>
                      </div>
                      {members.length === 0 ? (
                        <div className="rounded-md border border-dashed border-[#E5E7EB] py-12 text-center">
                          <Users className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                          <p className="text-[13px] font-medium text-[#202124]">No users in this role yet</p>
                          <Button size="sm" variant="outline" className={`mt-3 ${btnOutline}`} onClick={openAssign}><UserPlus className="h-3.5 w-3.5 mr-1.5" /> Add Users</Button>
                        </div>
                      ) : (
                        <div className="rounded-md border border-[#E5E7EB] divide-y divide-[#EEF0F3] overflow-hidden">
                          {members.map((u) => (
                            <div key={u.id} className="flex items-center justify-between px-4 py-2.5 hover:bg-[#F8F9FB]">
                              <div className="flex items-center gap-3 min-w-0">
                                <div className="h-8 w-8 shrink-0 rounded-full bg-[#EFF6FF] flex items-center justify-center text-[11px] font-semibold text-[#2563EB]">{initials(u.full_name || u.username)}</div>
                                <div className="min-w-0">
                                  <div className="text-[13px] font-medium text-[#202124] truncate">{u.full_name || u.username}</div>
                                  <div className="text-xs text-[#64748B] truncate">{u.username} · <span className="capitalize">{u.role.replace(/_/g, " ")}</span></div>
                                </div>
                              </div>
                              <Button variant="ghost" size="sm" className="h-8 rounded-md px-2.5 text-[13px] text-rose-600 hover:bg-rose-50 hover:text-rose-700" onClick={() => unassign(u.id)} title="Remove from this role">
                                <UserMinus className="h-3.5 w-3.5 mr-1.5" /> Remove
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                    </TabsContent>
                  </Tabs>
                </div>
              </>
            )}
          </div>
        </div>

        {/* FLOATING SAVE BAR */}
        {selectedId && dirty && (
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-30">
            <div className="flex items-center gap-3 rounded-lg border border-[#E5E7EB] bg-white shadow-lg pl-4 pr-2.5 py-2.5">
              <span className="flex items-center gap-2 text-[13px] text-[#202124]"><span className="h-2 w-2 rounded-full bg-amber-500" />You have unsaved changes</span>
              <Button size="sm" variant="ghost" className="h-8 px-3 text-[13px] text-[#64748B] hover:bg-[#F8F9FB] hover:text-[#202124]" onClick={() => selectedId && loadRole(selectedId)}>
                <Undo2 className="h-3.5 w-3.5 mr-1.5" /> Discard
              </Button>
              <Button size="sm" className={btnPrimary} onClick={saveRole} disabled={saving}>
                {saving ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Save className="h-3.5 w-3.5 mr-1.5" />} Save changes
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* NEW ROLE */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New Role</DialogTitle>
            <DialogDescription>Give the role a name. You will choose its permissions next.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input autoFocus placeholder="Role name (e.g. Finance Executive)" value={newName} onChange={(e) => setNewName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") createRole(); }} />
            <Input placeholder="Description (optional)" value={newDesc} onChange={(e) => setNewDesc(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" className={btnOutline} onClick={() => setNewOpen(false)}>Cancel</Button>
            <Button className={btnPrimary} onClick={createRole}>Create Role</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ADD USERS */}
      <Dialog open={assignOpen} onOpenChange={setAssignOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Add users to “{roleName}”</DialogTitle>
            <DialogDescription>A user can have one role. A user who already has another role is moved to this one.</DialogDescription>
          </DialogHeader>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <Input placeholder="Search by name, username or role…" value={userSearch} onChange={(e) => setUserSearch(e.target.value)} className="pl-8" />
          </div>
          {picked.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {picked.map((id) => {
                const u = allUsers.find((x) => x.id === id);
                return u ? (
                  <span key={id} className="inline-flex items-center gap-1 rounded-full bg-[#EFF6FF] text-[#2563EB] text-xs font-medium pl-2.5 pr-1 py-0.5">
                    {u.full_name || u.username}
                    <button type="button" onClick={() => setPicked((p) => p.filter((x) => x !== id))} className="rounded-full p-0.5 hover:bg-[#DBEAFE]"><X className="h-3 w-3" /></button>
                  </span>
                ) : null;
              })}
            </div>
          )}
          <div className="max-h-72 overflow-y-auto rounded-md border border-[#E5E7EB] divide-y divide-[#EEF0F3]" onWheel={(e) => e.stopPropagation()}>
            {filteredUsers.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#64748B]">No users found.</div>
            ) : filteredUsers.map((u) => {
              const already = u.role_id === selectedId;
              const checked = picked.includes(u.id);
              return (
                <button
                  key={u.id}
                  type="button"
                  disabled={already}
                  onClick={() => setPicked((p) => (checked ? p.filter((x) => x !== u.id) : [...p, u.id]))}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 text-left transition-colors ${already ? "opacity-50 cursor-not-allowed" : "hover:bg-[#F8F9FB]"} ${checked ? "bg-[#EFF6FF]" : ""}`}
                >
                  <Tick state={checked || already ? "all" : "none"} on={CHECK_ON} onChange={() => { }} />
                  <div className="h-8 w-8 shrink-0 rounded-full bg-[#EFF6FF] flex items-center justify-center text-[11px] font-semibold text-[#2563EB]">{initials(u.full_name || u.username)}</div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{u.full_name || u.username}</div>
                    <div className="text-xs text-[#64748B] truncate">{u.username} · <span className="capitalize">{u.role.replace(/_/g, " ")}</span></div>
                  </div>
                  {u.role_name && (
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${already ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
                      {already ? "In this role" : u.role_name}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" className={btnOutline} onClick={() => setAssignOpen(false)}>Cancel</Button>
            <Button className={btnPrimary} onClick={assign} disabled={picked.length === 0}>Add {picked.length > 0 ? `${picked.length} user${picked.length > 1 ? "s" : ""}` : "users"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* DELETE */}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{roleName}”?</DialogTitle>
            <DialogDescription>
              {members.length > 0
                ? `${members.length} user(s) will be removed from this role and go back to their normal access.`
                : "This role has no users."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" className={btnOutline} onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button className="h-8 rounded-md bg-rose-600 px-3 text-[13px] font-medium text-white shadow-none hover:bg-rose-700" onClick={deleteRole}>Delete role</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}