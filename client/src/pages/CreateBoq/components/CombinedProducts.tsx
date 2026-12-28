import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { clusterItems, summarize, groupDetails, codeOf, CombinedGroup } from "@/lib/combinedProducts";
import { parseTableData } from "../utils";

const nameOf = (item: any) => parseTableData(item.table_data).product_name || item.estimator;
const money = (v: number) => "₹" + v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function CombineProductsButton({ items, disabled, onCombine }: {
    items: any[]; disabled: boolean; onCombine: (ids: string[], name: string) => Promise<boolean>;
}) {
    const [open, setOpen] = useState(false);
    const [ids, setIds] = useState<string[]>([]);
    const [custom, setCustom] = useState("");
    const [primary, setPrimary] = useState("");
    const [busy, setBusy] = useState(false);
    const free = clusterItems(items).filter(e => !e.group).map(e => e.items[0]);
    const chosen = free.filter(i => ids.includes(i.id));
    // "custom" wins when typed; otherwise the picked primary (default: first selected).
    const name = custom.trim() || nameOf(chosen.find(i => i.id === primary) || chosen[0] || { table_data: {} }) || "";

    const submit = async () => {
        setBusy(true);
        const ok = await onCombine(chosen.map(i => i.id), name);
        setBusy(false);
        if (ok) setOpen(false);
    };

    return (
        <div className="flex justify-end">
            <Button variant="outline" size="sm" disabled={disabled || free.length < 2}
                onClick={() => { setIds([]); setCustom(""); setPrimary(""); setOpen(true); }}>
                Combine products
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Combine products</DialogTitle>
                        <DialogDescription>Select two or more. Each product keeps its own materials and calculations.</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2">
                        {free.map(item => (
                            <div key={item.id} className="flex items-center gap-3 text-sm">
                                <Checkbox id={`cmb-${item.id}`} checked={ids.includes(item.id)}
                                    onCheckedChange={c => setIds(p => c ? [...p, item.id] : p.filter(x => x !== item.id))} />
                                <label htmlFor={`cmb-${item.id}`} className="flex-1">{nameOf(item)}</label>
                                {ids.includes(item.id) && (
                                    <label className="flex items-center gap-1 text-xs text-slate-600">
                                        <input type="radio" name="primary" disabled={!!custom.trim()}
                                            checked={!custom.trim() && (chosen.find(i => i.id === primary) || chosen[0])?.id === item.id}
                                            onChange={() => setPrimary(item.id)} />
                                        Use this name
                                    </label>
                                )}
                            </div>
                        ))}
                    </div>
                    <Input value={custom} onChange={e => setCustom(e.target.value)} placeholder="Or type a custom name" />
                    <DialogFooter>
                        <Button disabled={busy || chosen.length < 2} onClick={submit}>
                            {chosen.length < 2 ? "Select at least 2" : `Combine as “${name}”`}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}

function EditDetails({ group, members, onSave }: { group: CombinedGroup; members: any[]; onSave: (group: CombinedGroup) => void }) {
    const [draft, setDraft] = useState<CombinedGroup | null>(null);
    const tds = members.map(m => parseTableData(m.table_data));
    const options = {
        unit: tds.map(td => String(td.configBasis?.requiredUnitType || td.unit || "Nos")),
        hsn: tds.map(td => codeOf(td, "hsn")),
        sac: tds.map(td => codeOf(td, "sac")),
    };
    return (
        <>
            <Button variant="outline" size="sm" onClick={() => setDraft({ ...group, ...groupDetails(members), lead: members[0].id })}>Edit details</Button>
            <Dialog open={!!draft} onOpenChange={o => !o && setDraft(null)}>
                <DialogContent className="max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Combined product details</DialogTitle>
                        <DialogDescription>These show on the combined line in Generate BOM, Finalize BOQ and downloads.</DialogDescription>
                    </DialogHeader>
                    {draft && (["name", "unit", "hsn", "sac"] as const).map(key => (
                        <label key={key} className="text-sm space-y-1 block">
                            <span>{{ name: "Name", unit: "Unit", hsn: "HSN", sac: "SAC" }[key]}</span>
                            <Input value={draft[key] || ""} onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
                            {key !== "name" && Array.from(new Set(options[key].filter(Boolean))).map(value => (
                                <Button key={value} type="button" variant="ghost" size="sm" onClick={() => setDraft({ ...draft, [key]: value })}>{value}</Button>
                            ))}
                        </label>
                    ))}
                    {draft && (
                        <div className="text-sm space-y-1">
                            <span>Description</span>
                            <textarea aria-label="Description" rows={4} className="w-full rounded-md border bg-background p-2"
                                value={draft.description || ""} onChange={e => setDraft({ ...draft, description: e.target.value })} />
                            {members.map((m, i) => (
                                <Button key={m.id} type="button" variant="ghost" size="sm"
                                    onClick={() => setDraft({ ...draft, description: tds[i].finalize_description || tds[i].subcategory || "" })}>Use from {nameOf(m)}</Button>
                            ))}
                        </div>
                    )}
                    <DialogFooter>
                        <Button disabled={!draft?.name.trim()} onClick={() => {
                            const { qty, ...saved } = draft as CombinedGroup & { qty?: number };
                            onSave(saved);
                            setDraft(null);
                        }}>Save details</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}

export function CombinedProductHeader({ group, members, total, open, onToggle, onUngroup, onTarget, onDetails }: {
    group: CombinedGroup; members: any[]; total: number; open: boolean; onToggle: () => void; onUngroup?: () => void; onTarget?: (value: number) => void; onDetails?: (group: CombinedGroup) => void;
}) {
    const s = summarize(members, total);
    return (
        <div className="rounded-lg border-2 border-purple-300 bg-purple-50 p-4 flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex-1 min-w-[12rem]">
                <div className="font-bold text-slate-900">{group.name}</div>
                <div className="text-xs text-slate-600">Combines {members.map(nameOf).join(", ")}</div>
            </div>
            {onTarget && (() => {
                // The first product sets the number shown; the others keep their ratio to it.
                const tds = members.map(m => parseTableData(m.table_data));
                const current = Number(tds[0].targetRequiredQty) || 0;
                const editable = current > 0 && tds.every(td => td.materialLines && td.targetRequiredQty !== undefined && !td.is_finalized);
                return (
                    <form key={current} className="flex items-center gap-2 text-sm" onSubmit={e => {
                        e.preventDefault();
                        const value = parseFloat(String(new FormData(e.currentTarget).get("target")));
                        if (value > 0 && value !== current) onTarget(value);
                    }}>
                        Project target
                        <Input name="target" type="number" min="0" step="any" defaultValue={current} disabled={!editable} className="w-24"
                            title={editable ? `Quantity of ${nameOf(members[0])}; other products scale in the same ratio` : "Change targets on the individual products"} />
                        <Button type="submit" size="sm" disabled={!editable}>Apply</Button>
                    </form>
                );
            })()}
            <div className="text-sm">Qty: <b>{s.qtyLabel}</b></div>
            {s.rate !== null && <div className="text-sm">Rate: <b>{money(s.rate)}</b> per {s.unit}</div>}
            <div className="text-sm">Total: <b>{money(total)}</b></div>
            <Button variant="outline" size="sm" onClick={onToggle}>{open ? "Hide products" : "Show products"}</Button>
            {onDetails && <EditDetails group={group} members={members} onSave={onDetails} />}
            {onUngroup && <Button variant="ghost" size="sm" onClick={onUngroup}>Ungroup</Button>}
        </div>
    );
}