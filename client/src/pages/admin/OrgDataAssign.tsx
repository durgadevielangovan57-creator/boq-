import { useEffect, useMemo, useState } from "react";
import {
    Building2, Check, ClipboardList, Download, FileSpreadsheet, FolderTree, Boxes, LayoutTemplate,
    Package, RefreshCw, Search, Send, Store, Tags, Trash2, Upload, X,
} from "lucide-react";
import { Layout } from "@/components/layout/Layout";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { SearchableSelect } from "@/components/ui/SearchableSelect";

type Kind = "categories" | "shops" | "materials" | "products" | "templates" | "boq_templates" | "bom_templates" | "vendor_categories";
const NO_OWN_COUNT: Kind[] = ["templates", "boq_templates", "bom_templates", "vendor_categories"];
const KINDS: { key: Kind; label: string; hint?: string; icon: typeof Store }[] = [
    { key: "categories", label: "Categories & Subcategories", icon: FolderTree },
    { key: "shops", label: "Shops", icon: Store },
    { key: "materials", label: "Materials", icon: Boxes },
    { key: "products", label: "Products", icon: Package },
    { key: "templates", label: "Material Templates", icon: LayoutTemplate },
    { key: "boq_templates", label: "Saved BOQ Templates", hint: "Finalize BOQ", icon: ClipboardList },
    { key: "bom_templates", label: "Saved BOM Templates", hint: "Generate BOM", icon: FileSpreadsheet },
    { key: "vendor_categories", label: "Vendor Categories", icon: Tags },
];
// Full labels kept for confirmation dialogs / toasts, same wording as before.
const FULL_LABEL: Record<Kind, string> = {
    categories: "Categories & Subcategories",
    shops: "Shops",
    materials: "Materials",
    products: "Products",
    templates: "Material Templates",
    boq_templates: "Saved BOQ Templates (Finalize BOQ)",
    bom_templates: "Saved BOM Templates (Generate BOM)",
    vendor_categories: "Vendor Categories",
};

type Company = { id: number; companyName: string; planId: string; shared: Kind[] } & Record<Kind, number>;

const initials = (name: string) =>
    name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "?";

export default function OrgDataAssign() {
    const { toast } = useToast();
    const [companies, setCompanies] = useState<Company[] | null>(null);
    const [original, setOriginal] = useState<Record<Kind, number> | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState<string | null>(null);

    // ---- UI-only state ----
    const [selectedId, setSelectedId] = useState<number | null>(null);
    const [search, setSearch] = useState("");
    const [tab, setTab] = useState<"data" | "projects">("data");

    // ---- Projects: send / export / import (project details only) ----
    const [ctiProjects, setCtiProjects] = useState<{ id: string; name: string; client: string; location: string }[]>([]);
    const [projId, setProjId] = useState("");
    const [projBusy, setProjBusy] = useState(false);
    const [withBom, setWithBom] = useState(false);
    type Transfer = { id: number; orgId: number; company: string; orgProjectId: number | null; sentAt: string; projectExists: boolean };
    const [transfers, setTransfers] = useState<Transfer[]>([]);

    const selected = useMemo(() => companies?.find((c) => c.id === selectedId) ?? null, [companies, selectedId]);
    // Projects panel always acts on the company selected in the list.
    const projOrg = selected ? String(selected.id) : "";

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return (companies ?? []).filter((c) => !q || c.companyName.toLowerCase().includes(q) || String(c.planId ?? "").toLowerCase().includes(q));
    }, [companies, search]);

    const call = async (path: string, body?: unknown) => {
        const res = await fetch(`/api/org/superadmin/${path}`, {
            method: body ? "POST" : "GET",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("authToken") ?? ""}` },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || "Request failed");
        return data;
    };

    const load = () =>
        call("companies")
            .then((d) => {
                setCompanies(d.companies);
                setOriginal(d.original);
                setError("");
            })
            .catch((e) => setError(e.message));
    useEffect(() => {
        load();
        call("cti-projects").then((d) => setCtiProjects(d.projects || [])).catch(() => undefined);
    }, []);

    // Select the first company once loaded; keep selection valid after refreshes.
    useEffect(() => {
        if (!companies || companies.length === 0) return;
        if (selectedId === null || !companies.some((c) => c.id === selectedId)) setSelectedId(companies[0].id);
    }, [companies, selectedId]);

    const loadTransfers = (id: string) => {
        if (!id) return setTransfers([]);
        call(`project-transfers/${encodeURIComponent(id)}`)
            .then((d) => setTransfers(d.transfers || []))
            .catch(() => setTransfers([]));
    };
    useEffect(() => {
        loadTransfers(projId);
    }, [projId]);

    const removeTransfer = async (t: Transfer) => {
        if (!window.confirm(`Remove this copy from ${t.company}?\n\nIts BOM and draft purchase orders for this copy are removed too. Approved/submitted purchase orders are kept. Your original project is not changed.`)) return;
        try {
            const res = await fetch(`/api/org/superadmin/project-transfers/${t.id}`, { method: "DELETE", headers: authHeader() });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.message || "Failed");
            toast({ title: "Removed from company", description: "Only that company's copy was removed." });
            loadTransfers(projId);
        } catch (e: any) {
            toast({ title: "Not removed", description: e.message, variant: "destructive" });
        }
    };

    const needCompanyAndProject = (needProject: boolean) => {
        if (!projOrg || (needProject && !projId)) {
            toast({ title: needProject ? "Choose a company and a project first" : "Choose a company first", variant: "destructive" });
            return false;
        }
        return true;
    };

    const authHeader = () => ({ Authorization: `Bearer ${localStorage.getItem("authToken") ?? ""}` });

    const sendProject = async (again = false) => {
        if (!needCompanyAndProject(true)) return;
        setProjBusy(true);
        try {
            const res = await fetch(`/api/org/superadmin/project-send/${projOrg}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeader() },
                body: JSON.stringify({ projectId: projId, sendAgain: again, includeBom: withBom }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 409 && window.confirm(`${data.message}\n\nSend another copy?`)) {
                setProjBusy(false);
                return sendProject(true);
            }
            if (!res.ok) throw new Error(data.message || "Failed");
            toast({ title: "Project sent", description: "Project details copied to the company. Your original project is unchanged." });
            loadTransfers(projId);
        } catch (e: any) {
            if (e.message) toast({ title: "Not sent", description: e.message, variant: "destructive" });
        } finally {
            setProjBusy(false);
        }
    };

    const exportProject = async () => {
        if (!projId) {
            toast({ title: "Choose a project first", variant: "destructive" });
            return;
        }
        try {
            const res = await fetch(`/api/org/superadmin/project-export/${projId}${withBom ? "?includeBom=1" : ""}`, { headers: authHeader() });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Export failed");
            const blob = await res.blob();
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `project-${ctiProjects.find((p) => p.id === projId)?.name.replace(/[^a-z0-9]+/gi, "-") || "export"}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
        } catch (e: any) {
            toast({ title: "Export failed", description: e.message, variant: "destructive" });
        }
    };

    const importProject = async (file: File | undefined, again = false, parsed?: unknown) => {
        if (!file || !needCompanyAndProject(false)) return;
        setProjBusy(true);
        try {
            const content = parsed ?? JSON.parse(await file.text());
            const res = await fetch(`/api/org/superadmin/project-import/${projOrg}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeader() },
                body: JSON.stringify({ file: content, allowDuplicate: again }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 409 && window.confirm(`${data.message}\n\nImport another copy?`)) {
                setProjBusy(false);
                return importProject(file, true, content);
            }
            if (!res.ok) throw new Error(data.message || "Import failed");
            toast({ title: "Project imported", description: data.project });
        } catch (e: any) {
            if (e.message) toast({ title: "Not imported", description: e.message, variant: "destructive" });
        } finally {
            setProjBusy(false);
        }
    };

    const change = async (c: Company, kind: Kind, assign: boolean) => {
        const label = FULL_LABEL[kind];
        if (!assign && !window.confirm(`Remove shared ${label} from ${c.companyName}? Anything this company created itself is kept.`)) return;
        setBusy(`${c.id}-${kind}`);
        try {
            await call(`share/${c.id}/${assign ? "assign" : "unassign"}`, { kinds: [kind] });
            toast({ title: assign ? "Assigned" : "Removed", description: `${label} - ${c.companyName}` });
            await load();
        } catch (e: any) {
            toast({ title: "Error", description: e.message, variant: "destructive" });
        } finally {
            setBusy(null);
        }
    };

    const pick = (id: number) => {
        setSelectedId(id);
    };

    const total = KINDS.length;

    return (
        <Layout>
            <div className="space-y-4 rounded-2xl bg-slate-50/70 p-1 sm:p-2">
                {/* Page header */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-600 text-white shadow-sm">
                            <Building2 className="h-5 w-5" />
                        </div>
                        <div>
                            <h1 className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">Organization Data</h1>
                            <p className="text-xs text-slate-500">
                                {companies ? `${companies.length} ${companies.length === 1 ? "company" : "companies"}` : "Loading companies"}
                            </p>
                        </div>
                    </div>
                    <Button variant="outline" size="sm" onClick={load} className="gap-2 border-blue-200 text-blue-700 hover:bg-blue-50">
                        <RefreshCw className="h-4 w-4" /> Refresh
                    </Button>
                </div>

                <p className="rounded-lg border border-blue-100 bg-blue-50/60 px-3 py-2 text-xs leading-relaxed text-slate-600">
                    Assigned data is shared, not copied, so nothing is duplicated. The company can use it but cannot change it. Whatever the
                    company creates itself stays in its own account. Removing a share never deletes the company's own data or your original data.
                </p>

                {error ? (
                    <p className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
                ) : !companies ? (
                    <p className="text-sm text-slate-500">Loading...</p>
                ) : companies.length === 0 ? (
                    <p className="text-sm text-slate-500">No registered companies yet.</p>
                ) : (
                    <div className="grid gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
                        {/* ---------- Company list ---------- */}
                        <aside className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:sticky lg:top-4 lg:max-h-[calc(100vh-8rem)]">
                            <div className="space-y-2 border-b border-slate-100 p-3">
                                <div className="flex items-center justify-between">
                                    <p className="text-sm font-semibold text-slate-800">Companies</p>
                                    <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700">
                                        {filtered.length === companies.length ? companies.length : `${filtered.length} of ${companies.length}`}
                                    </span>
                                </div>
                                <div className="relative">
                                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                                    <input
                                        value={search}
                                        onChange={(e) => setSearch(e.target.value)}
                                        placeholder="Search companies..."
                                        aria-label="Search companies"
                                        className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-8 text-sm outline-none transition focus:border-blue-400 focus:bg-white focus:ring-2 focus:ring-blue-100"
                                    />
                                    {search && (
                                        <button
                                            type="button"
                                            aria-label="Clear search"
                                            onClick={() => setSearch("")}
                                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-600"
                                        >
                                            <X className="h-4 w-4" />
                                        </button>
                                    )}
                                </div>
                            </div>
                            <ul className="max-h-72 divide-y divide-slate-50 overflow-y-auto p-1.5 lg:max-h-none lg:flex-1">
                                {filtered.length === 0 ? (
                                    <li className="px-3 py-6 text-center text-sm text-slate-500">No company found</li>
                                ) : (
                                    filtered.map((c) => {
                                        const active = c.id === selectedId;
                                        return (
                                            <li key={c.id}>
                                                <button
                                                    type="button"
                                                    onClick={() => pick(c.id)}
                                                    aria-current={active ? "true" : undefined}
                                                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 ${active ? "bg-blue-600 text-white shadow-sm" : "hover:bg-blue-50"
                                                        }`}
                                                >
                                                    <span
                                                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${active ? "bg-white/20 text-white" : "bg-blue-100 text-blue-700"
                                                            }`}
                                                    >
                                                        {initials(c.companyName)}
                                                    </span>
                                                    <span className="min-w-0 flex-1">
                                                        <span className={`block truncate text-sm font-medium ${active ? "text-white" : "text-slate-800"}`}>{c.companyName}</span>
                                                        <span className={`block truncate text-xs ${active ? "text-blue-100" : "text-slate-500"}`}>
                                                            {c.shared.length}/{total} shared
                                                        </span>
                                                    </span>
                                                    {active && <Check className="h-4 w-4 shrink-0" />}
                                                </button>
                                            </li>
                                        );
                                    })
                                )}
                            </ul>
                        </aside>

                        {/* ---------- Selected company ---------- */}
                        <section className="min-w-0 space-y-4">
                            {selected && (
                                <>
                                    {/* Selected-company banner */}
                                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-100 bg-white p-3 shadow-sm">
                                        <div className="flex min-w-0 items-center gap-3">
                                            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-sm font-semibold text-white">
                                                {initials(selected.companyName)}
                                            </span>
                                            <div className="min-w-0">
                                                <p className="text-xs text-slate-500">Selected company</p>
                                                <p className="truncate text-lg font-semibold leading-tight text-slate-900">{selected.companyName}</p>
                                            </div>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 text-xs">
                                            {selected.planId && (
                                                <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-slate-600">Plan: {selected.planId}</span>
                                            )}
                                            <span className="rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 font-medium text-blue-700">
                                                {selected.shared.length} of {total} shared
                                            </span>
                                        </div>
                                    </div>

                                    {/* Tabs */}
                                    <div className="flex gap-1 rounded-lg bg-slate-100 p-1 text-sm sm:w-fit" role="tablist">
                                        {([
                                            ["data", "Shared data"],
                                            ["projects", "Projects"],
                                        ] as const).map(([key, label]) => (
                                            <button
                                                key={key}
                                                role="tab"
                                                aria-selected={tab === key}
                                                onClick={() => setTab(key)}
                                                className={`flex-1 rounded-md px-4 py-1.5 font-medium transition sm:flex-none ${tab === key ? "bg-white text-blue-700 shadow-sm" : "text-slate-600 hover:text-slate-900"
                                                    }`}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>

                                    {/* ---------- Data categories ---------- */}
                                    {tab === "data" && (
                                        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                                            <div className="grid divide-y divide-slate-100 xl:grid-cols-2 xl:divide-y-0">
                                                {KINDS.map((k, i) => {
                                                    const on = selected.shared.includes(k.key);
                                                    const working = busy === `${selected.id}-${k.key}`;
                                                    const Icon = k.icon;
                                                    return (
                                                        <div
                                                            key={k.key}
                                                            className={`flex items-center gap-3 px-3 py-2.5 xl:border-b xl:border-slate-100 ${i % 2 === 0 ? "xl:border-r" : ""
                                                                } ${i >= total - 2 ? "xl:border-b-0" : ""}`}
                                                        >
                                                            <span
                                                                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${on ? "bg-blue-100 text-blue-700" : "bg-slate-100 text-slate-500"
                                                                    }`}
                                                            >
                                                                <Icon className="h-[18px] w-[18px]" />
                                                            </span>
                                                            <div className="min-w-0 flex-1">
                                                                <p className="truncate text-sm font-medium text-slate-800">
                                                                    {k.label}
                                                                    {k.hint && <span className="ml-1.5 text-xs font-normal text-slate-400">{k.hint}</span>}
                                                                </p>
                                                                <p className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                                                                    <span className={`inline-flex items-center gap-1 font-medium ${on ? "text-blue-700" : "text-slate-500"}`}>
                                                                        <span className={`h-1.5 w-1.5 rounded-full ${on ? "bg-blue-600" : "bg-slate-300"}`} />
                                                                        {on ? `Shared (${original?.[k.key] ?? 0} from original)` : "Not shared"}
                                                                    </span>
                                                                    {!NO_OWN_COUNT.includes(k.key) && <span>company's own: {selected[k.key]}</span>}
                                                                </p>
                                                            </div>
                                                            {on ? (
                                                                <Button
                                                                    size="sm"
                                                                    variant="outline"
                                                                    disabled={working}
                                                                    onClick={() => change(selected, k.key, false)}
                                                                    className="h-8 border-slate-200 text-slate-700 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                                                                >
                                                                    Remove
                                                                </Button>
                                                            ) : (
                                                                <Button
                                                                    size="sm"
                                                                    disabled={working}
                                                                    onClick={() => change(selected, k.key, true)}
                                                                    className="h-8 bg-blue-600 text-white hover:bg-blue-700"
                                                                >
                                                                    Assign
                                                                </Button>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    )}

                                    {/* ---------- Projects panel ---------- */}
                                    {tab === "projects" && (
                                        <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                                            <div>
                                                <p className="font-semibold text-slate-900">Projects: send, export and import</p>
                                                <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                                                    Moves project details, and the BOM too when "Include BOM" is ticked. Each send or import creates a copy for the company, which
                                                    starts as editable drafts; your original project and BOM are never changed. BOQ and POs are not included yet.
                                                </p>
                                            </div>

                                            <div className="space-y-1">
                                                <p className="text-xs font-medium text-slate-500">Original project</p>
                                                <SearchableSelect
                                                    value={projId}
                                                    onValueChange={setProjId}
                                                    placeholder="Choose original project..."
                                                    searchPlaceholder="Search by project or client name..."
                                                    emptyText="No project found"
                                                    options={ctiProjects.map((p) => ({ value: p.id, label: p.name, sublabel: p.client || undefined }))}
                                                />
                                            </div>

                                            <div className="rounded-lg border border-blue-100 bg-blue-50/50 p-3">
                                                <p className="mb-2 text-xs text-slate-600">
                                                    Actions below apply to <span className="font-semibold text-blue-700">{selected.companyName}</span> only.
                                                </p>
                                                <label className="mb-3 flex w-fit items-center gap-2 text-sm text-slate-700">
                                                    <input
                                                        type="checkbox"
                                                        className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                                                        checked={withBom}
                                                        onChange={(e) => setWithBom(e.target.checked)}
                                                    />
                                                    Include BOM (versions and items)
                                                </label>
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <Button size="sm" disabled={projBusy} onClick={() => sendProject()} className="gap-1.5 bg-blue-600 text-white hover:bg-blue-700">
                                                        <Send className="h-4 w-4" /> Send to company
                                                    </Button>
                                                    <Button size="sm" variant="outline" onClick={exportProject} className="gap-1.5 border-blue-200 text-blue-700 hover:bg-blue-50">
                                                        <Download className="h-4 w-4" /> Export file
                                                    </Button>
                                                    <label
                                                        className={`inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-md border border-blue-200 bg-white px-3 text-sm font-medium text-blue-700 transition hover:bg-blue-50 ${projBusy ? "pointer-events-none opacity-50" : ""
                                                            }`}
                                                    >
                                                        <Upload className="h-4 w-4" /> Import file
                                                        <input
                                                            type="file"
                                                            className="sr-only"
                                                            accept=".json,application/json"
                                                            disabled={projBusy}
                                                            onChange={(e) => {
                                                                importProject(e.target.files?.[0]);
                                                                e.target.value = "";
                                                            }}
                                                        />
                                                    </label>
                                                    <span className="text-xs text-slate-500">Import goes into {selected.companyName}</span>
                                                </div>
                                            </div>

                                            {projId && (
                                                <div className="space-y-2 border-t border-slate-100 pt-3">
                                                    <p className="text-sm font-medium text-slate-800">Copies of the chosen project already sent</p>
                                                    {transfers.length === 0 ? (
                                                        <p className="text-xs text-slate-500">None sent yet.</p>
                                                    ) : (
                                                        <div className="divide-y divide-slate-100 rounded-lg border border-slate-100">
                                                            {transfers.map((t) => (
                                                                <div
                                                                    key={t.id}
                                                                    className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm ${t.orgId === selected.id ? "bg-blue-50/60" : ""}`}
                                                                >
                                                                    <span className="min-w-[10rem] flex-1 font-medium text-slate-800">
                                                                        {t.company}
                                                                        {t.orgId === selected.id && (
                                                                            <span className="ml-2 rounded-full bg-blue-100 px-2 py-0.5 text-[11px] font-medium text-blue-700">selected</span>
                                                                        )}
                                                                    </span>
                                                                    <span className="text-xs text-slate-500">sent {new Date(t.sentAt).toLocaleString()}</span>
                                                                    {!t.projectExists && <span className="text-xs text-amber-600">company already deleted this copy</span>}
                                                                    <Button
                                                                        size="sm"
                                                                        variant="outline"
                                                                        onClick={() => removeTransfer(t)}
                                                                        className="h-8 gap-1.5 border-slate-200 text-slate-700 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                                                                    >
                                                                        <Trash2 className="h-3.5 w-3.5" />
                                                                        {t.projectExists ? "Remove from company" : "Clear record"}
                                                                    </Button>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </>
                            )}
                        </section>
                    </div>
                )}
            </div>
        </Layout>
    );
}