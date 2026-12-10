import { useEffect, useMemo, useState } from "react";
import { Check, CheckCheck, ChevronsUpDown, Loader2, Maximize2, Minimize2, Search, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";

/**
 * "Sync to PMS" — self-contained button + dialog.
 * Shown only for a FINAL version and only when the server has PMS configured.
 *   BOM version -> tasks under key step "Procurement"
 *   BOQ version -> tasks under key step "Execution"
 * Every task: start = today, end = today + 7 days (same for the key step).
 */
type Props = {
    versionId?: string | null;
    boqProjectId?: string | null;
    isFinal?: boolean;
    type: "bom" | "boq";
};

type Employee = { id: string; name: string; empCode: string; department: string; designation: string };
type PmsProject = { id: string; title: string; projectCode: string };

/** Who a group of PMS tasks goes to. Empty `departments` = all departments. */
type Assignment = { departments: string[]; assignerId: string; taskOwnerId: string; assigneeIds: string[] };
type PartKey = "self" | "linked_bom";
const EMPTY_ASSIGNMENT: Assignment = { departments: [], assignerId: "", taskOwnerId: "", assigneeIds: [] };
const isValidAssignment = (a: Assignment) => !!a.assignerId && !!a.taskOwnerId;

type Option = { value: string; label: string; hint?: string };

/**
 * Dropdown with an always-visible search box.
 * The list opens INLINE (inside the dialog, pushing content down) instead of in a
 * floating popover, so it can never be hidden behind / clipped by the dialog and
 * the search box is always shown and focusable.
 */
function DropdownPanel({
    open, onToggle, triggerLabel, isPlaceholder, q, setQ, searchPlaceholder, children,
}: {
    open: boolean; onToggle: () => void; triggerLabel: string; isPlaceholder: boolean;
    q: string; setQ: (v: string) => void; searchPlaceholder: string; children: React.ReactNode;
}) {
    return (
        <div className="w-full min-w-0 overflow-hidden rounded-md border bg-white">
            <button type="button" onClick={onToggle} aria-expanded={open}
                className="flex h-10 w-full items-center justify-between px-3 text-left text-sm">
                <span className={isPlaceholder ? "min-w-0 truncate text-slate-500" : "min-w-0 truncate"}>{triggerLabel}</span>
                <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
            </button>
            {open && (
                <div className="border-t">
                    <div className="flex items-center gap-2 border-b px-3">
                        <Search className="h-4 w-4 text-slate-400 shrink-0" />
                        <input
                            autoFocus
                            value={q}
                            onChange={(e) => setQ(e.target.value)}
                            placeholder={searchPlaceholder}
                            className="h-9 w-full bg-transparent text-sm outline-none"
                        />
                    </div>
                    {/* stopPropagation: lets the mouse wheel scroll this list inside the dialog */}
                    <div className="max-h-48 overflow-y-auto overflow-x-hidden" onWheel={(e) => e.stopPropagation()}>
                        {children}
                    </div>
                </div>
            )}
        </div>
    );
}

function filterOptions(options: Option[], q: string) {
    const needle = q.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((o) => `${o.label} ${o.hint || ""}`.toLowerCase().includes(needle));
}

/** Single-select dropdown with a search box. */
function SearchableSelect({
    value, onChange, options, placeholder,
}: { value: string; onChange: (v: string) => void; options: Option[]; placeholder: string }) {
    const [open, setOpen] = useState(false);
    const [q, setQ] = useState("");
    const selected = options.find((o) => o.value === value);
    const shown = useMemo(() => filterOptions(options, q), [options, q]);

    return (
        <DropdownPanel
            open={open}
            onToggle={() => { setOpen((v) => !v); setQ(""); }}
            triggerLabel={selected ? selected.label : placeholder}
            isPlaceholder={!selected}
            q={q} setQ={setQ} searchPlaceholder="Search…"
        >
            {shown.length === 0 && <div className="px-3 py-3 text-xs text-slate-500">No results</div>}
            {shown.map((o) => (
                <button
                    type="button"
                    key={o.value}
                    onClick={() => { onChange(o.value); setOpen(false); setQ(""); }}
                    className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-slate-100"
                >
                    <Check className={`h-4 w-4 shrink-0 ${o.value === value ? "opacity-100" : "opacity-0"}`} />
                    <span className="min-w-0 truncate">{o.label}</span>
                    {o.hint && <span className="ml-auto pl-2 text-[11px] text-slate-400 shrink-0">{o.hint}</span>}
                </button>
            ))}
        </DropdownPanel>
    );
}

/** Multi-select dropdown (tick several) with a search box. Stays open while ticking. */
function MultiSelect({
    values, onChange, options, placeholder,
    searchPlaceholder = "Search assignees…", emptyText = "No employees found", countNoun = "assignees",
}: {
    values: string[]; onChange: (v: string[]) => void; options: Option[]; placeholder: string;
    searchPlaceholder?: string; emptyText?: string; countNoun?: string;
}) {
    const [open, setOpen] = useState(false);
    const [q, setQ] = useState("");
    const shown = useMemo(() => filterOptions(options, q), [options, q]);
    const selectedOpts = options.filter((o) => values.includes(o.value));
    const label =
        selectedOpts.length === 0
            ? placeholder
            : selectedOpts.length <= 2
                ? selectedOpts.map((o) => o.label).join(", ")
                : `${selectedOpts.length} ${countNoun} selected`;

    const toggle = (id: string) =>
        onChange(values.includes(id) ? values.filter((x) => x !== id) : [...values, id]);

    return (
        <DropdownPanel
            open={open}
            onToggle={() => { setOpen((v) => !v); setQ(""); }}
            triggerLabel={label}
            isPlaceholder={selectedOpts.length === 0}
            q={q} setQ={setQ} searchPlaceholder={searchPlaceholder}
        >
            {shown.length === 0 && <div className="px-3 py-3 text-xs text-slate-500">{emptyText}</div>}
            {shown.map((o) => {
                const checked = values.includes(o.value);
                return (
                    <label key={o.value} className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-slate-100">
                        <input
                            type="checkbox"
                            className="h-4 w-4 accent-indigo-600"
                            checked={checked}
                            onChange={() => toggle(o.value)}
                        />
                        <span className="min-w-0 truncate">{o.label}</span>
                        {o.hint && <span className="ml-auto pl-2 text-[11px] text-slate-400 shrink-0">{o.hint}</span>}
                    </label>
                );
            })}
            {values.length > 0 && (
                <button type="button" onClick={() => onChange([])}
                    className="w-full border-t px-3 py-1.5 text-left text-xs text-indigo-600 hover:bg-slate-50">
                    Clear selection
                </button>
            )}
        </DropdownPanel>
    );
}

/**
 * Department (one or more) + Assigner + Task Owner + Assignees for ONE group of tasks.
 * Department only narrows the people lists (nothing selected = everyone), so picking
 * several departments lets assignees come from all of them.
 */
function AssignmentFields({
    value, onChange, employees, departments,
}: { value: Assignment; onChange: (v: Assignment) => void; employees: Employee[]; departments: string[] }) {
    const people = useMemo(
        () => (value.departments.length === 0 ? employees : employees.filter((e) => value.departments.includes(e.department))),
        [employees, value.departments],
    );
    const personOptions: Option[] = useMemo(
        () => people.map((e) => ({ value: e.id, label: `${e.name}${e.empCode ? ` (${e.empCode})` : ""}`, hint: e.department })),
        [people],
    );
    const departmentOptions: Option[] = useMemo(() => departments.map((d) => ({ value: d, label: d })), [departments]);
    // The default assigner (Sam) can belong to another department; keep him selectable/visible
    // even when the department filter narrows the list.
    const isDefaultAssigner = (id: string) => /^sam\b/i.test((employees.find((e) => e.id === id)?.name || "").trim());
    const assignerOptions: Option[] = useMemo(() => {
        if (!value.assignerId || personOptions.some((o) => o.value === value.assignerId)) return personOptions;
        const e = employees.find((x) => x.id === value.assignerId);
        return e ? [{ value: e.id, label: `${e.name}${e.empCode ? ` (${e.empCode})` : ""}`, hint: e.department }, ...personOptions] : personOptions;
    }, [personOptions, value.assignerId, employees]);

    const onDepartmentsChange = (ds: string[]) => {
        // Drop selections that no longer belong to the chosen department(s).
        const ok = (id: string) => ds.length === 0 || ds.includes(employees.find((e) => e.id === id)?.department ?? "");
        onChange({
            departments: ds,
            assignerId: value.assignerId && (ok(value.assignerId) || isDefaultAssigner(value.assignerId)) ? value.assignerId : "",
            taskOwnerId: value.taskOwnerId && ok(value.taskOwnerId) ? value.taskOwnerId : "",
            assigneeIds: value.assigneeIds.filter(ok),
        });
    };

    return (
        <div className="space-y-4 min-w-0 w-full">
            <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                    <Label className="text-xs font-bold uppercase">Department</Label>
                    <span className="text-[11px] text-slate-500">
                        {value.departments.length > 0 ? `${value.departments.length} selected` : "all departments – pick one or more to narrow"}
                    </span>
                </div>
                <MultiSelect
                    values={value.departments}
                    onChange={onDepartmentsChange}
                    options={departmentOptions}
                    placeholder="All departments"
                    searchPlaceholder="Search departments…"
                    emptyText="No departments found"
                    countNoun="departments"
                />
            </div>

            <div className="space-y-1.5">
                <Label className="text-xs font-bold uppercase">Assigner</Label>
                <SearchableSelect value={value.assignerId} onChange={(v) => onChange({ ...value, assignerId: v })} options={assignerOptions} placeholder="Select assigner" />
            </div>

            <div className="space-y-1.5">
                <Label className="text-xs font-bold uppercase">Task Owner</Label>
                <SearchableSelect value={value.taskOwnerId} onChange={(v) => onChange({ ...value, taskOwnerId: v })} options={personOptions} placeholder="Select task owner" />
            </div>

            <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                    <Label className="text-xs font-bold uppercase">Assignees</Label>
                    <span className="text-[11px] text-slate-500">
                        {value.assigneeIds.length > 0 ? `${value.assigneeIds.length} selected` : "none selected – task owner will be the assignee"}
                    </span>
                </div>
                <MultiSelect values={value.assigneeIds} onChange={(v) => onChange({ ...value, assigneeIds: v })} options={personOptions} placeholder="Select assignees (optional)" />
            </div>
        </div>
    );
}

export default function SyncToPmsButton({ versionId, boqProjectId, isFinal, type }: Props) {
    const { toast } = useToast();
    const [enabled, setEnabled] = useState(false);
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [fullScreen, setFullScreen] = useState(false);

    const [departments, setDepartments] = useState<string[]>([]);
    const [employees, setEmployees] = useState<Employee[]>([]);
    const [projects, setProjects] = useState<PmsProject[]>([]);
    const [matchedBy, setMatchedBy] = useState<"saved" | "name" | null>(null);

    const [pmsProjectId, setPmsProjectId] = useState<string>("");
    // "self" = this version's tasks (shared block); "linked_bom" = Procurement tasks of a BOQ's source BOM.
    const [assignments, setAssignments] = useState<Record<PartKey, Assignment>>({ self: EMPTY_ASSIGNMENT, linked_bom: EMPTY_ASSIGNMENT });
    // true = one set of people for every task (original behaviour).
    const [sameForBoth, setSameForBoth] = useState(true);

    type PreviewItem = { key?: string; name: string; category?: string; alreadySynced?: boolean };
    type PreviewPart = { type: "bom" | "boq"; keyStep: string; versionNumber: number; total: number; newCount: number; skipCount: number; items?: PreviewItem[] };
    const [preview, setPreview] = useState<{ total: number; newCount: number; skipCount: number; keyStep: string; parts?: PreviewPart[] } | null>(null);
    // null = unknown yet; true = everything from this version is already in PMS
    const [synced, setSynced] = useState<boolean | null>(null);
    const [error, setError] = useState<string>("");
    // Tasks the user UNticked in the dialog ("<partIndex>:<key>"). Empty = everything is sent (default).
    const [excluded, setExcluded] = useState<Set<string>>(new Set());
    const [progress, setProgress] = useState<{ done: number; failed: number; total: number } | null>(null);

    const keyStepName = type === "bom" ? "Procurement" : "Execution";

    // Is the feature switched on server-side? (checked once)
    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const r = await apiFetch("/api/pms-sync/config");
                if (r.ok) {
                    const d = await r.json();
                    if (alive) setEnabled(!!d.enabled);
                }
            } catch {
                /* feature simply stays hidden */
            }
        })();
        return () => { alive = false; };
    }, []);

    const refreshStatus = async () => {
        if (!enabled || !isFinal || !versionId) return;
        try {
            const r = await apiFetch(`/api/pms-sync/status?versionId=${encodeURIComponent(versionId)}`);
            if (r.ok) {
                const d = await r.json();
                setSynced(!!d.synced);
            }
        } catch {
            /* badge simply stays neutral */
        }
    };

    useEffect(() => {
        setSynced(null);
        refreshStatus();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, isFinal, versionId]);

    const loadDialogData = async () => {
        setLoading(true);
        setError("");
        setPreview(null);
        try {
            const [optResp, prevResp] = await Promise.all([
                apiFetch(`/api/pms-sync/options?boqProjectId=${encodeURIComponent(boqProjectId || "")}`),
                apiFetch(`/api/pms-sync/preview`, { method: "POST", body: JSON.stringify({ versionId }) }),
            ]);
            const opt = await optResp.json().catch(() => ({}));
            if (!optResp.ok) throw new Error(opt.message || "Could not load PMS data");
            setDepartments(opt.departments || []);
            setEmployees(opt.employees || []);
            // Default assigner = Sam (only fills an EMPTY assigner; can be changed freely).
            const emps: Employee[] = opt.employees || [];
            const sam = emps.find((e) => /^sam\b/i.test((e.name || "").trim())) || emps.find((e) => /\bsam\b/i.test(e.name || ""));
            if (sam) {
                setAssignments((prev) => ({
                    self: prev.self.assignerId ? prev.self : { ...prev.self, assignerId: sam.id },
                    linked_bom: prev.linked_bom.assignerId ? prev.linked_bom : { ...prev.linked_bom, assignerId: sam.id },
                }));
            }
            setProjects(opt.projects || []);
            setMatchedBy(opt.matchedBy || null);
            setPmsProjectId(opt.selectedProjectId || "");

            const prev = await prevResp.json().catch(() => ({}));
            if (!prevResp.ok) throw new Error(prev.message || "Could not build preview");
            setPreview(prev);
        } catch (e: any) {
            setError(e?.message || "Something went wrong");
        } finally {
            setLoading(false);
        }
    };

    const openDialog = () => {
        setOpen(true);
        setAssignments({ self: EMPTY_ASSIGNMENT, linked_bom: EMPTY_ASSIGNMENT });
        setSameForBoth(true);
        setExcluded(new Set());
        loadDialogData();
    };

    const projectOptions: Option[] = useMemo(
        () => projects.map((p) => ({ value: p.id, label: p.title, hint: p.projectCode })),
        [projects],
    );

    const partKeyOf = (pi: number): PartKey => (pi === 0 ? "self" : "linked_bom");
    // Parts that still have new tasks to create (BOQ with linked BOM => up to two).
    const activeKeys: PartKey[] = (preview?.parts || [])
        .map((p, pi) => (p.newCount > 0 ? partKeyOf(pi) : null))
        .filter((k): k is PartKey => k !== null);
    // Separate people per part only when there are two parts to sync AND the user turned "same for both" off.
    const canSplit = activeKeys.length > 1;
    const split = canSplit && !sameForBoth;

    const setAssignment = (key: PartKey, v: Assignment) => setAssignments((prev) => ({ ...prev, [key]: v }));

    const onSameForBothChange = (checked: boolean) => {
        setSameForBoth(checked);
        // Start the Procurement block from what is already filled in, so nothing has to be re-picked.
        if (!checked) setAssignments((prev) => ({ ...prev, linked_bom: prev.self }));
    };

    const assignmentFilled = split
        ? activeKeys.every((k) => isValidAssignment(assignments[k]))
        : isValidAssignment(assignments.self);

    // New (not yet in PMS) tasks of a part, and how many of them are still ticked.
    const newItemsOf = (pi: number): PreviewItem[] => (preview?.parts?.[pi]?.items || []).filter((i) => !i.alreadySynced && i.key);
    const isTicked = (pi: number, key?: string) => !!key && !excluded.has(`${pi}:${key}`);
    const hasItemList = (preview?.parts || []).some((p) => (p.items || []).length > 0);
    const selectedCountOf = (pi: number) => (hasItemList ? newItemsOf(pi).filter((i) => isTicked(pi, i.key)).length : (preview?.parts?.[pi]?.newCount || 0));
    const selectedTotal = hasItemList ? (preview?.parts || []).reduce((n, _p, pi) => n + selectedCountOf(pi), 0) : (preview?.newCount || 0);
    const toggleTask = (pi: number, key: string) =>
        setExcluded((prev) => { const n = new Set(prev); const k = `${pi}:${key}`; if (n.has(k)) n.delete(k); else n.add(k); return n; });
    const setAllTasks = (pi: number, on: boolean) =>
        setExcluded((prev) => {
            const n = new Set(prev);
            newItemsOf(pi).forEach((i) => { const k = `${pi}:${i.key}`; if (on) n.delete(k); else n.add(k); });
            return n;
        });

    const canSync = !!pmsProjectId && assignmentFilled && !!preview && selectedTotal > 0 && !syncing;

    const BATCH_SIZE = 5;

    const doSync = async () => {
        setSyncing(true);
        setError("");
        const total = selectedTotal;
        let created = 0;
        let failed = 0;
        let skipped = 0;
        const keySteps: string[] = [];
        const failures: any[] = [];
        setProgress({ done: 0, failed: 0, total });
        try {
            // A BOQ with a linked source BOM has two parts: [0] = this BOQ (Execution),
            // [1] = its BOM (Procurement). Only parts that have new lines are sent.
            const parts: PreviewPart[] = preview?.parts && preview.parts.length > 0
                ? preview.parts
                : [{ type, keyStep: keyStepName, versionNumber: 0, total: 0, newCount: total, skipCount: 0 }];

            for (let pi = 0; pi < parts.length; pi++) {
                if (parts[pi].newCount <= 0) continue;
                if (hasItemList && selectedCountOf(pi) === 0) continue; // everything in this part was unticked
                const partItems = newItemsOf(pi);
                const hasUnticked = hasItemList && partItems.some((i) => !isTicked(pi, i.key));
                const selectedKeys = hasUnticked ? partItems.filter((i) => isTicked(pi, i.key)).map((i) => i.key as string) : null;
                let failedInPart = 0;
                // Send the tasks in small batches so the progress bar can move.
                // Each batch only touches lines not yet in PMS, so retries never duplicate.
                for (let guard = 0; guard < 1000; guard++) {
                    const a = split ? assignments[partKeyOf(pi)] : assignments.self;
                    const resp = await apiFetch("/api/pms-sync/sync", {
                        method: "POST",
                        body: JSON.stringify({
                            versionId,
                            part: pi === 0 ? "self" : "linked_bom",
                            pmsProjectId,
                            assignerId: a.assignerId,
                            taskOwnerId: a.taskOwnerId,
                            assigneeIds: a.assigneeIds,
                            department: a.departments.length > 0 ? a.departments.join(", ") : null,
                            limit: BATCH_SIZE,
                            skip: failedInPart,
                            ...(selectedKeys ? { selectedKeys } : {}),
                        }),
                    });
                    const d = await resp.json().catch(() => ({}));
                    if (!resp.ok) throw new Error(d.message || "Sync failed");
                    created += d.created || 0;
                    failed += d.failed || 0;
                    failedInPart += d.failed || 0;
                    if (guard === 0) skipped += d.skipped || 0;
                    if (d.keyStep && !keySteps.includes(d.keyStep)) keySteps.push(d.keyStep);
                    if (Array.isArray(d.failures)) failures.push(...d.failures);
                    setProgress({ done: created, failed, total });
                    if (!d.remaining || (d.created || 0) + (d.failed || 0) === 0) break;
                }
            }
            const keyStep = keySteps.join(" + ") || keyStepName;

            toast({
                title: failed ? "Synced with some errors" : "Synced to PMS",
                description: `${created} task(s) created under "${keyStep}"${skipped ? `, ${skipped} already existed` : ""}${failed ? `, ${failed} failed` : ""}.`,
                variant: failed ? "destructive" : undefined,
            });
            if (failed) {
                setError(`${failed} task(s) failed: ${failures.slice(0, 20).map((f: any) => `${f.name} (${f.error})`).join("; ")}`);
                await loadDialogData();
            } else {
                setOpen(false);
            }
        } catch (e: any) {
            setError(
                `${e?.message || "Sync failed"}${created > 0 ? ` — ${created} task(s) were already created; press Sync again to continue with the rest.` : ""}`,
            );
            await loadDialogData();
        } finally {
            setSyncing(false);
            setProgress(null);
            refreshStatus();
        }
    };

    if (!enabled || !isFinal || !versionId) return null;

    return (
        <>
            <Button
                variant="outline"
                size="icon"
                className={
                    synced
                        ? "h-9 w-9 border border-emerald-200 bg-emerald-50 text-emerald-600 hover:text-emerald-700 hover:border-emerald-300 shadow-sm shrink-0"
                        : "h-9 w-9 border border-indigo-200 bg-indigo-50 text-indigo-600 hover:text-indigo-700 hover:border-indigo-300 shadow-sm shrink-0"
                }
                title={
                    synced
                        ? "Already synced to PMS"
                        : type === "boq"
                            ? 'Sync this final BOQ and its source BOM to PMS (Execution + Procurement tasks)'
                            : `Sync this final BOM to PMS (creates tasks under "${keyStepName}")`
                }
                onClick={openDialog}
            >
                {synced ? <CheckCheck className="h-4 w-4" /> : <Send className="h-4 w-4" />}
            </Button>

            <Dialog open={open} onOpenChange={(v) => !syncing && setOpen(v)}>
                <DialogContent className={`${fullScreen ? "w-[98vw] sm:max-w-[98vw] h-[96vh] max-h-[96vh]" : "w-[95vw] sm:max-w-xl max-h-[90vh]"} overflow-y-auto overflow-x-hidden [&>*]:min-w-0`}>
                    <button
                        type="button"
                        onClick={() => setFullScreen((v) => !v)}
                        title={fullScreen ? "Exit full screen" : "Full screen"}
                        className="absolute right-12 top-4 rounded-sm opacity-70 transition-opacity hover:opacity-100"
                    >
                        {fullScreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                    </button>
                    <DialogHeader>
                        <DialogTitle>Sync to PMS</DialogTitle>
                        <DialogDescription>
                            {preview?.parts && preview.parts.length > 1 ? (
                                <>Creates <b>Execution</b> tasks from this BOQ and <b>Procurement</b> tasks from its source BOM (V{preview.parts[1].versionNumber}). Each task runs from today to 7 days from today.</>
                            ) : (
                                <>Creates tasks under the key step <b>{keyStepName}</b>. Each task runs from today to 7 days from today.</>
                            )}
                        </DialogDescription>
                    </DialogHeader>

                    {loading ? (
                        <div className="flex items-center justify-center py-10 text-slate-500">
                            <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading from PMS…
                        </div>
                    ) : (
                        <div className="space-y-4 min-w-0 w-full">
                            <div className="space-y-1.5">
                                <div className="flex items-center justify-between">
                                    <Label className="text-xs font-bold uppercase">PMS Project</Label>
                                    {matchedBy && pmsProjectId && (
                                        <span className="text-[11px] text-slate-500">
                                            {matchedBy === "saved" ? "used last time – you can change it" : "matched by name – you can change it"}
                                        </span>
                                    )}
                                </div>
                                <SearchableSelect value={pmsProjectId} onChange={setPmsProjectId} options={projectOptions} placeholder="Select PMS project" />
                            </div>

                            {canSplit && (
                                <label className="flex items-center gap-2 rounded-md border bg-slate-50 px-3 py-2 text-xs text-slate-700 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        className="h-4 w-4 accent-indigo-600"
                                        checked={sameForBoth}
                                        onChange={(e) => onSameForBothChange(e.target.checked)}
                                    />
                                    <span>
                                        Use the same people for <b>Execution</b> and <b>Procurement</b> tasks
                                    </span>
                                </label>
                            )}

                            {split ? (
                                activeKeys.map((k) => {
                                    const part = preview?.parts?.[k === "self" ? 0 : 1];
                                    return (
                                        <div key={k} className="space-y-3 min-w-0 rounded-md border border-indigo-100 p-3">
                                            <div className="text-xs font-semibold text-indigo-800">
                                                {part ? `${part.keyStep} tasks (${part.type.toUpperCase()} V${part.versionNumber})` : k}
                                                {part ? ` – ${part.newCount} new` : ""}
                                            </div>
                                            <AssignmentFields
                                                value={assignments[k]}
                                                onChange={(v) => setAssignment(k, v)}
                                                employees={employees}
                                                departments={departments}
                                            />
                                        </div>
                                    );
                                })
                            ) : (
                                <AssignmentFields
                                    value={assignments.self}
                                    onChange={(v) => setAssignment("self", v)}
                                    employees={employees}
                                    departments={departments}
                                />
                            )}

                            {/* Choose what goes to PMS: everything ticked by default; untick to leave it out (sync it later). */}
                            {!syncing && hasItemList && (preview?.parts || []).map((part, pi) => {
                                const items = newItemsOf(pi);
                                if (items.length === 0) return null;
                                const ticked = items.filter((i) => isTicked(pi, i.key)).length;
                                return (
                                    <div key={`${part.type}-${pi}`} className="space-y-1.5 min-w-0 rounded-md border p-3">
                                        <div className="flex items-center justify-between gap-2">
                                            <Label className="text-xs font-bold uppercase">
                                                {part.keyStep} tasks to send ({ticked}/{items.length})
                                            </Label>
                                            <div className="flex items-center gap-3 text-[11px]">
                                                <button type="button" className="text-indigo-600 hover:underline" onClick={() => setAllTasks(pi, true)}>Select all</button>
                                                <button type="button" className="text-slate-500 hover:underline" onClick={() => setAllTasks(pi, false)}>Clear</button>
                                            </div>
                                        </div>
                                        <div className={`${fullScreen ? "max-h-[45vh]" : "max-h-48"} overflow-y-auto overflow-x-hidden rounded border bg-white`} onWheel={(e) => e.stopPropagation()}>
                                            {items.map((i) => (
                                                <label key={i.key} className="flex min-w-0 items-center gap-2 border-b last:border-b-0 px-3 py-1.5 text-sm cursor-pointer hover:bg-slate-50">
                                                    <input
                                                        type="checkbox"
                                                        className="h-4 w-4 accent-indigo-600 shrink-0"
                                                        checked={isTicked(pi, i.key)}
                                                        onChange={() => toggleTask(pi, i.key as string)}
                                                    />
                                                    <span className="min-w-0 truncate">{i.name}</span>
                                                    {i.category && <span className="ml-auto pl-2 text-[11px] text-slate-400 shrink-0">{i.category}</span>}
                                                </label>
                                            ))}
                                        </div>
                                        {ticked < items.length && (
                                            <p className="text-[11px] text-amber-700">
                                                {items.length - ticked} left out – they stay un-synced; open Sync again later to send them.
                                            </p>
                                        )}
                                    </div>
                                );
                            })}

                            {syncing && progress && progress.total > 0 && (() => {
                                const handled = progress.done + progress.failed;
                                const pct = Math.min(100, Math.round((handled / progress.total) * 100));
                                return (
                                    <div className="rounded-md border border-indigo-200 bg-indigo-50 px-3 py-3 space-y-2">
                                        <div className="flex items-center justify-between text-xs font-medium text-indigo-800">
                                            <span className="flex items-center gap-1.5">
                                                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Syncing to PMS…
                                            </span>
                                            <span>{handled} / {progress.total} tasks · {pct}%</span>
                                        </div>
                                        <div className="h-2 w-full overflow-hidden rounded-full bg-indigo-100">
                                            <div className="h-full rounded-full bg-indigo-600 transition-all duration-300" style={{ width: `${pct}%` }} />
                                        </div>
                                        <p className="text-[11px] text-indigo-700">
                                            Please keep this window open until it finishes.
                                            {progress.failed > 0 && <span className="text-red-600"> {progress.failed} failed so far.</span>}
                                        </p>
                                    </div>
                                );
                            })()}

                            {!syncing && preview && (
                                preview.total > 0 && preview.newCount === 0 ? (
                                    <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">
                                        <CheckCheck className="h-4 w-4 shrink-0" />
                                        Already synced to PMS — all {preview.total} task(s) exist. Nothing new to sync.
                                    </div>
                                ) : (
                                    <div className="rounded-md border bg-slate-50 px-3 py-2 text-xs text-slate-700 space-y-1">
                                        {preview.parts && preview.parts.length > 1 ? (
                                            preview.parts.map((p, pi) => (
                                                <div key={p.type}>
                                                    <b>{p.keyStep}</b> ({p.type.toUpperCase()} V{p.versionNumber}):{" "}
                                                    {p.total === 0 ? "no lines found" : p.newCount === 0 ? "already synced" : `${selectedCountOf(pi)} new task(s)${selectedCountOf(pi) < p.newCount ? ` (of ${p.newCount} new)` : ""}`}
                                                    {p.newCount > 0 && p.skipCount > 0 && <> · {p.skipCount} already in PMS (skipped)</>}
                                                </div>
                                            ))
                                        ) : (
                                            <div>
                                                {selectedTotal} new task(s) will be created{selectedTotal < preview.newCount && <> (of {preview.newCount} new)</>}
                                                {preview.skipCount > 0 && <> · {preview.skipCount} already in PMS (skipped)</>}
                                                {preview.newCount === 0 && preview.total === 0 && (
                                                    <> — no {type === "bom" ? "material lines" : "products"} found in this final version.</>
                                                )}
                                            </div>
                                        )}
                                        {preview.parts && preview.parts.length > 1 && (
                                            <div className="font-medium">Total: {selectedTotal} new task(s) will be created</div>
                                        )}
                                    </div>
                                )
                            )}
                        </div>
                    )}

                    {error && <p className="text-xs text-red-600 break-words">{error}</p>}

                    <DialogFooter>
                        <Button variant="outline" onClick={() => setOpen(false)} disabled={syncing}>Cancel</Button>
                        <Button onClick={doSync} disabled={!canSync}>
                            {syncing && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                            {syncing && progress && progress.total > 0
                                ? `Syncing ${Math.min(100, Math.round(((progress.done + progress.failed) / progress.total) * 100))}%`
                                : "Sync to PMS"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}