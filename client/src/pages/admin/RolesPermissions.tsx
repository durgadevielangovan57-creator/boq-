import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  BadgeCheck, Check, ChevronDown, Copy, Eye, Loader2, Minus, Pencil, Plus, PlusCircle, Save, Search,
  ShieldCheck, Trash2, UserMinus, UserPlus, Users, Undo2, X,
} from "lucide-react";
import { Layout } from "@/components/layout/Layout";
import OverviewTabBar from "@/components/OverviewTabBar";
import { ALL_SIDEBAR_MODULES, PERMISSION_GROUPS } from "@/lib/permissions";

/**
 * Roles & Permissions (Zoho-Books style).
 * Left: roles.  Right: permission grid + users of the selected role.
 * Saving a role / assigning users updates the existing per-user sidebar access on the server.
 */

type Action = "view" | "create" | "edit" | "delete" | "approve";
type Perm = Record<Action, boolean>;
type PermMap = Record<string, Perm>;
type Tri = "none" | "some" | "all";

const ACTIONS: { key: Action; label: string; icon: any; on: string; text: string }[] = [
  { key: "view", label: "View", icon: Eye, on: "bg-blue-600 border-blue-600", text: "text-blue-600" },
  { key: "create", label: "Create", icon: PlusCircle, on: "bg-emerald-600 border-emerald-600", text: "text-emerald-600" },
  { key: "edit", label: "Edit", icon: Pencil, on: "bg-amber-500 border-amber-500", text: "text-amber-600" },
  { key: "delete", label: "Delete", icon: Trash2, on: "bg-rose-600 border-rose-600", text: "text-rose-600" },
  { key: "approve", label: "Approve", icon: BadgeCheck, on: "bg-violet-600 border-violet-600", text: "text-violet-600" },
];

interface RoleRow { id: string; name: string; description: string | null; user_count: number; module_count: number }
interface UserRow { id: string; username: string; role: string; full_name: string | null; role_id?: string | null; role_name?: string | null }

const LABELS: Record<string, string> = Object.fromEntries(ALL_SIDEBAR_MODULES.map((m) => [m.key, m.label]));
const emptyPerm = (): Perm => ({ view: false, create: false, edit: false, delete: false, approve: false });
const full = (): Perm => ({ view: true, create: true, edit: true, delete: true, approve: true });
const viewOnly = (): Perm => ({ ...emptyPerm(), view: true });

const AVATAR_COLORS = [
  "from-blue-500 to-indigo-600", "from-emerald-500 to-teal-600", "from-amber-500 to-orange-600",
  "from-rose-500 to-pink-600", "from-violet-500 to-purple-600", "from-cyan-500 to-sky-600",
];
const colorFor = (s: string) => AVATAR_COLORS[s.split("").reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_COLORS.length];
const initials = (s: string) => s.trim().split(/\s+/).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("") || "?";

/** Small coloured tick box that supports an "indeterminate" state. */
function Tick({ state, onChange, on, title, small }: { state: Tri; onChange: (v: boolean) => void; on: string; title?: string; small?: boolean }) {
  const size = small ? "h-4 w-4" : "h-[18px] w-[18px]";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "all" ? true : state === "some" ? "mixed" : false}
      title={title}
      onClick={() => onChange(state !== "all")}
      className={`inline-flex ${size} items-center justify-center rounded-[5px] border transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${state === "none" ? "border-slate-300 bg-white hover:border-slate-400" : `${on} text-white shadow-sm`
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

  return (
    <Layout>
      <div className="pb-24">
        <OverviewTabBar active="access-control" />

        {/* HEADER */}
        <div className="sticky top-0 z-10 border-b bg-white/80 backdrop-blur px-6 py-5 -mx-4 md:-mx-8">
          <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-4">
              <div className="h-12 w-12 flex items-center justify-center rounded-2xl bg-gradient-to-br from-primary to-indigo-600 shadow-md shadow-primary/20">
                <ShieldCheck className="h-6 w-6 text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">Roles &amp; Permissions</h1>
                <p className="text-sm text-muted-foreground">Create a role, choose what it can do, then add users to it.</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Link href="/admin/access-control" className="text-xs text-slate-500 hover:text-primary underline-offset-2 hover:underline">Per-user access →</Link>
              <Button onClick={() => setNewOpen(true)} className="shadow-sm"><Plus className="h-4 w-4 mr-2" /> New Role</Button>
            </div>
          </div>
        </div>

        <div className="max-w-7xl mx-auto mt-6 grid grid-cols-1 lg:grid-cols-[300px_1fr] gap-6 items-start">
          {/* ROLES LIST */}
          <div className="rounded-2xl border bg-white shadow-sm lg:sticky lg:top-28">
            <div className="p-4 pb-3 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Roles</h2>
                <span className="text-xs text-slate-500">{roles.length} total</span>
              </div>
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                <Input value={roleSearch} onChange={(e) => setRoleSearch(e.target.value)} placeholder="Search roles…" className="pl-8 h-9" />
              </div>
            </div>
            <div className="px-2 pb-2 max-h-[60vh] overflow-y-auto">
              {loadingRoles ? (
                <div className="p-2 space-y-2">{[...Array(4)].map((_, i) => <div key={i} className="h-14 bg-muted animate-pulse rounded-xl" />)}</div>
              ) : filteredRoles.length === 0 ? (
                <div className="px-4 py-8 text-center">
                  <div className="mx-auto mb-3 h-11 w-11 rounded-full bg-slate-100 flex items-center justify-center"><ShieldCheck className="h-5 w-5 text-slate-400" /></div>
                  <p className="text-sm font-medium text-slate-700">{roles.length === 0 ? "No roles yet" : "No match"}</p>
                  {roles.length === 0 && <p className="text-xs text-muted-foreground mt-1">Click <b>New Role</b> to create your first one.</p>}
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
                        className={`w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-left border transition ${active ? "bg-primary/5 border-primary/30 shadow-sm" : "border-transparent hover:bg-slate-50"
                          }`}
                      >
                        <div className={`h-10 w-10 shrink-0 rounded-xl bg-gradient-to-br ${colorFor(r.name)} flex items-center justify-center text-white text-sm font-bold shadow-sm`}>
                          {initials(r.name)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className={`text-sm font-semibold truncate ${active ? "text-primary" : "text-slate-900"}`}>{r.name}</div>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
                            <span className="flex items-center gap-1"><Users className="h-3 w-3" />{r.user_count}</span>
                            <span className="h-1 w-1 rounded-full bg-slate-300" />
                            <span>{r.module_count} pages</span>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* ROLE DETAIL */}
          <div className="rounded-2xl border bg-white shadow-sm overflow-hidden min-h-[360px]">
            {!selectedId ? (
              <div className="py-20 px-6 text-center">
                <div className="mx-auto mb-4 h-16 w-16 rounded-2xl bg-gradient-to-br from-primary/10 to-indigo-100 flex items-center justify-center">
                  <ShieldCheck className="h-8 w-8 text-primary" />
                </div>
                <h3 className="text-base font-semibold text-slate-900">Select a role to manage its access</h3>
                <p className="mt-1 text-sm text-muted-foreground">Or create a new role. You can tick permissions in a few clicks.</p>
                <Button className="mt-5" onClick={() => setNewOpen(true)}><Plus className="h-4 w-4 mr-2" /> New Role</Button>
              </div>
            ) : detailLoading ? (
              <div className="py-24 flex justify-center"><Loader2 className="h-7 w-7 animate-spin text-slate-400" /></div>
            ) : (
              <>
                {/* Role header */}
                <div className="p-5 border-b bg-gradient-to-b from-slate-50/80 to-white">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="flex items-start gap-4 flex-1 min-w-[280px]">
                      <div className={`h-14 w-14 shrink-0 rounded-2xl bg-gradient-to-br ${colorFor(roleName)} flex items-center justify-center text-white text-lg font-bold shadow-md`}>
                        {initials(roleName)}
                      </div>
                      <div className="grid gap-1.5 flex-1 max-w-xl">
                        <Input
                          value={roleName}
                          onChange={(e) => { setRoleName(e.target.value); setDirty(true); }}
                          placeholder="Role name"
                          className="h-10 text-base font-semibold border-transparent bg-transparent px-2 hover:border-slate-200 focus:bg-white focus:border-slate-300"
                        />
                        <Input
                          value={roleDesc}
                          onChange={(e) => { setRoleDesc(e.target.value); setDirty(true); }}
                          placeholder="Add a short description (optional)"
                          className="h-8 text-sm border-transparent bg-transparent px-2 text-slate-600 hover:border-slate-200 focus:bg-white focus:border-slate-300"
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" onClick={cloneRole}><Copy className="h-4 w-4 mr-1.5" /> Clone</Button>
                      <Button variant="outline" size="sm" className="text-rose-600 border-rose-200 hover:bg-rose-50" onClick={() => setDeleteOpen(true)}>
                        <Trash2 className="h-4 w-4 mr-1.5" /> Delete
                      </Button>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div className="rounded-xl border bg-white px-4 py-2.5">
                      <div className="text-[11px] uppercase tracking-wide text-slate-500">Pages visible</div>
                      <div className="text-lg font-semibold text-slate-900">{visibleCount}<span className="text-sm font-normal text-slate-400"> / {allKeys.length}</span></div>
                    </div>
                    <div className="rounded-xl border bg-white px-4 py-2.5">
                      <div className="text-[11px] uppercase tracking-wide text-slate-500">Users in role</div>
                      <div className="text-lg font-semibold text-slate-900">{members.length}</div>
                    </div>
                    <div className="rounded-xl border bg-white px-4 py-2.5 hidden sm:block">
                      <div className="text-[11px] uppercase tracking-wide text-slate-500">Status</div>
                      <div className={`text-sm font-semibold mt-1 ${dirty ? "text-amber-600" : "text-emerald-600"}`}>{dirty ? "Unsaved changes" : "All changes saved"}</div>
                    </div>
                  </div>
                </div>

                <div className="p-5">
                  <Tabs defaultValue="permissions">
                    <TabsList className="rounded-xl bg-muted/60 p-1.5">
                      <TabsTrigger value="permissions" className="rounded-lg px-4"><ShieldCheck className="h-4 w-4 mr-2" />Permissions</TabsTrigger>
                      <TabsTrigger value="users" className="rounded-lg px-4">
                        <Users className="h-4 w-4 mr-2" />Users
                        <span className="ml-2 rounded-full bg-slate-200 px-2 text-[11px] font-semibold text-slate-700">{members.length}</span>
                      </TabsTrigger>
                    </TabsList>

                    {/* PERMISSIONS */}
                    <TabsContent value="permissions" className="mt-4 space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative flex-1 min-w-[220px] max-w-sm">
                          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
                          <Input value={moduleSearch} onChange={(e) => setModuleSearch(e.target.value)} placeholder="Search modules…" className="pl-8 h-9" />
                        </div>
                        <Button variant="outline" size="sm" onClick={() => setPreset(allKeys, "full")}>Full access</Button>
                        <Button variant="outline" size="sm" onClick={() => setPreset(allKeys, "view")}>View only</Button>
                        <Button variant="outline" size="sm" onClick={() => setPreset(allKeys, "none")}>Clear all</Button>
                        <Button variant="ghost" size="sm" className="text-slate-500" onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(PERMISSION_GROUPS.map((g) => g.section)))}>
                          {collapsed.size ? "Expand all" : "Collapse all"}
                        </Button>
                      </div>

                      <div className="rounded-xl border overflow-hidden">
                        {/* column header */}
                        <div className="grid grid-cols-[1fr_repeat(5,72px)] items-center bg-slate-50 border-b px-4 py-2.5 sticky top-[88px] z-[5]">
                          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Module</div>
                          {ACTIONS.map((a) => (
                            <div key={a.key} className="flex flex-col items-center gap-1.5">
                              <span className={`flex items-center gap-1 text-[11px] font-semibold ${a.text}`}><a.icon className="h-3.5 w-3.5" />{a.label}</span>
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
                            <div key={g.section} className="border-b last:border-b-0">
                              <div className="grid grid-cols-[1fr_repeat(5,72px)] items-center bg-slate-100/70 px-4 py-2">
                                <button type="button" onClick={() => toggleGroup(g.section)} className="flex items-center gap-2 text-left">
                                  <ChevronDown className={`h-4 w-4 text-slate-500 transition-transform ${isOpen ? "" : "-rotate-90"}`} />
                                  <span className="text-sm font-semibold text-slate-800">{g.section}</span>
                                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${on ? "bg-primary/10 text-primary" : "bg-slate-200 text-slate-500"}`}>{on}/{g.keys.length}</span>
                                </button>
                                {ACTIONS.map((a) => (
                                  <div key={a.key} className="flex justify-center">
                                    <Tick state={tri(g.keys, a.key)} on={a.on} small onChange={(v) => setColumn(g.keys, a.key, v)} title={`${a.label}: whole ${g.section}`} />
                                  </div>
                                ))}
                              </div>
                              {isOpen && keys.map((k) => (
                                <div key={k} className="grid grid-cols-[1fr_repeat(5,72px)] items-center px-4 py-2 border-t border-slate-100 hover:bg-primary/[0.03]">
                                  <div className="flex items-center gap-2 pl-6 min-w-0">
                                    <Tick state={rowTri(k)} on="bg-slate-700 border-slate-700" small onChange={(v) => setPreset([k], v ? "full" : "none")} title="Select / clear the whole row" />
                                    <span className="text-sm text-slate-800 truncate">{LABELS[k] || k}</span>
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

                      <p className="text-xs text-muted-foreground">
                        <b>View</b> decides whether the page shows in the sidebar. Create, Edit, Delete and Approve are saved with the role and
                        start working in each screen as it is connected to them. Ticking any action also ticks View.
                      </p>
                    </TabsContent>

                    {/* USERS */}
                    <TabsContent value="users" className="mt-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <p className="text-sm text-muted-foreground">People who currently have this role.</p>
                        <Button size="sm" onClick={openAssign}><UserPlus className="h-4 w-4 mr-1.5" /> Add Users</Button>
                      </div>
                      {members.length === 0 ? (
                        <div className="rounded-xl border border-dashed py-12 text-center">
                          <div className="mx-auto mb-3 h-12 w-12 rounded-full bg-slate-100 flex items-center justify-center"><Users className="h-5 w-5 text-slate-400" /></div>
                          <p className="text-sm font-medium text-slate-700">No users in this role yet</p>
                          <Button size="sm" variant="outline" className="mt-3" onClick={openAssign}><UserPlus className="h-4 w-4 mr-1.5" /> Add Users</Button>
                        </div>
                      ) : (
                        <div className="rounded-xl border divide-y overflow-hidden">
                          {members.map((u) => (
                            <div key={u.id} className="flex items-center justify-between px-4 py-3 hover:bg-slate-50/70">
                              <div className="flex items-center gap-3 min-w-0">
                                <div className={`h-9 w-9 rounded-full bg-gradient-to-br ${colorFor(u.username)} flex items-center justify-center text-xs font-bold text-white`}>{initials(u.full_name || u.username)}</div>
                                <div className="min-w-0">
                                  <div className="text-sm font-medium text-slate-900 truncate">{u.full_name || u.username}</div>
                                  <div className="text-xs text-muted-foreground truncate">{u.username} · <span className="capitalize">{u.role.replace(/_/g, " ")}</span></div>
                                </div>
                              </div>
                              <Button variant="ghost" size="sm" className="text-rose-600 hover:bg-rose-50 hover:text-rose-700" onClick={() => unassign(u.id)} title="Remove from this role">
                                <UserMinus className="h-4 w-4 mr-1.5" /> Remove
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
            <div className="flex items-center gap-4 rounded-2xl border bg-slate-900 text-white shadow-2xl pl-5 pr-3 py-3">
              <span className="flex items-center gap-2 text-sm"><span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />You have unsaved changes</span>
              <Button size="sm" variant="ghost" className="text-slate-200 hover:bg-white/10 hover:text-white" onClick={() => selectedId && loadRole(selectedId)}>
                <Undo2 className="h-4 w-4 mr-1.5" /> Discard
              </Button>
              <Button size="sm" className="bg-emerald-500 hover:bg-emerald-600 text-white" onClick={saveRole} disabled={saving}>
                {saving ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <Save className="h-4 w-4 mr-1.5" />} Save changes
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
            <Button variant="outline" onClick={() => setNewOpen(false)}>Cancel</Button>
            <Button onClick={createRole}>Create Role</Button>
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
                  <span key={id} className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary text-xs font-medium pl-2.5 pr-1 py-0.5">
                    {u.full_name || u.username}
                    <button type="button" onClick={() => setPicked((p) => p.filter((x) => x !== id))} className="rounded-full p-0.5 hover:bg-primary/20"><X className="h-3 w-3" /></button>
                  </span>
                ) : null;
              })}
            </div>
          )}
          <div className="max-h-72 overflow-y-auto rounded-xl border divide-y" onWheel={(e) => e.stopPropagation()}>
            {filteredUsers.length === 0 ? (
              <div className="p-8 text-center text-sm text-muted-foreground">No users found.</div>
            ) : filteredUsers.map((u) => {
              const already = u.role_id === selectedId;
              const checked = picked.includes(u.id);
              return (
                <button
                  key={u.id}
                  type="button"
                  disabled={already}
                  onClick={() => setPicked((p) => (checked ? p.filter((x) => x !== u.id) : [...p, u.id]))}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 text-left transition ${already ? "opacity-50 cursor-not-allowed" : "hover:bg-slate-50"} ${checked ? "bg-primary/5" : ""}`}
                >
                  <Tick state={checked || already ? "all" : "none"} on="bg-primary border-primary" onChange={() => { }} />
                  <div className={`h-8 w-8 rounded-full bg-gradient-to-br ${colorFor(u.username)} flex items-center justify-center text-[11px] font-bold text-white`}>{initials(u.full_name || u.username)}</div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{u.full_name || u.username}</div>
                    <div className="text-xs text-muted-foreground truncate">{u.username} · <span className="capitalize">{u.role.replace(/_/g, " ")}</span></div>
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
            <Button variant="outline" onClick={() => setAssignOpen(false)}>Cancel</Button>
            <Button onClick={assign} disabled={picked.length === 0}>Add {picked.length > 0 ? `${picked.length} user${picked.length > 1 ? "s" : ""}` : "users"}</Button>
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
            <Button variant="outline" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button className="bg-rose-600 hover:bg-rose-700 text-white" onClick={deleteRole}>Delete role</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}