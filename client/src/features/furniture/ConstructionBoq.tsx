import { Fragment, useState } from "react";
import { downloadExcel, downloadPdf } from "./exports";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Trash2, Copy, ChevronDown, ChevronRight } from "lucide-react";
import { MaterialPicker, type PickItem } from "./MaterialPicker";
import { Breakdown } from "./Breakdown";
import { factor, materialList, newBuild, steps, unitRate } from "./recipes";
import { useToast } from "@/hooks/use-toast";
import { SECTIONS, UNITS, amount, dimensionsFor, quantity, summarise, type Charges, type Line, type Unit } from "./boq";

export interface BoqState { project: string; client?: string; lines: Line[]; charges: Charges; }

export const newLine = (patch: Partial<Line> = {}): Line => ({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, section: SECTIONS[0], description: "", unit: "sqft",
    nos: 1, length: 0, breadth: 0, height: 0, rate: 0, allIn: false, ...patch,
});

export const EMPTY_BOQ: BoqState = { project: "", lines: [newLine()], charges: { overheadPct: 0, profitPct: 0, gstPct: 0 } };

// Each item lists its selectable types; a type presets the sizes or mix used in the calculation.
type Kind = [string, Record<string, number>?];
type Item = [string, string, Unit, string?, Kind[]?];
const mix = (s: number, a: number): Kind => [`1:${s}:${a}`, { c: 1, s, a }];
const dia: Kind[] = [8, 10, 12, 16, 20, 25, 32].map((d) => [`${d} mm`, { dia: d }]);
const plaster: Kind[] = [6, 12, 15, 20].map((t) => [`${t} mm`, { t }]);
const ADD: [string, Item[]][] = [
    ["Civil", [["Excavation", SECTIONS[0], "cum"], ["PCC", SECTIONS[1], "cum", "pcc", [mix(4, 8), mix(3, 6), mix(2, 4)]], ["RCC", SECTIONS[1], "cum", "rcc20"], ["Steel bars", SECTIONS[1], "kg", "steel", dia]]],
    ["Walls", [["Red brick", SECTIONS[2], "sqm", "brick", [["190×90×90", {}], ["230×110×75", { l: 230, h: 75, w: 110 }]]],
    ["Fly ash brick", SECTIONS[2], "sqm", "brick", [["230×115×75", { l: 230, h: 75, w: 115 }]]],
    ["AAC block", SECTIONS[2], "sqm", "aac", [100, 150, 200].map((w): Kind => [`${w} mm thick`, { w }])], ["Plaster", SECTIONS[3], "sqm", "plaster", plaster]]],
    ["Finishes", [["Floor tiling", SECTIONS[4], "sqft", "tile"], ["Waterproofing", SECTIONS[4], "sqft", "waterproof"], ["Painting", SECTIONS[5], "sqft", "paint", [["2 coats", { coats: 2 }], ["3 coats", { coats: 3 }]]], ["False ceiling", SECTIONS[6], "sqft"]]],
    ["Services and other", [["Doors / windows", SECTIONS[7], "nos"], ["Electrical", SECTIONS[9], "nos"], ["Plumbing", SECTIONS[10], "nos"], ["Other item", SECTIONS[11], "sqft"]]],
];
const STEPS = ["1. Project", "2. Items and sizes", "3. Review and download"];

const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const toUnit = (u: string): Unit | null => {
    const x = u.trim().toLowerCase().replace(/[. ]/g, "");
    const map: Record<string, Unit> = {
        sqft: "sqft", sft: "sqft", sqm: "sqm", sqmt: "sqm", cft: "cft", cum: "cum", rft: "rft",
        rmt: "rmt", m: "rmt", mtr: "rmt", nos: "nos", no: "nos", each: "nos", pcs: "nos", kg: "kg", kgs: "kg", lot: "lot", ls: "lot"
    };
    return map[x] || null;
};

export function ConstructionBoq({ boq, onChange, items }: { boq: BoqState; onChange: (b: BoqState) => void; items: PickItem[] }) {
    const { toast } = useToast();
    const summary = summarise(boq.lines, boq.charges);
    const update = (id: string, patch: Partial<Line>) => onChange({
        ...boq, lines: boq.lines.map((l) => {
            if (l.id !== id) return l;
            const next = { ...l, ...patch };
            // A material working sets the line rate; drop it if the new unit cannot use it.
            if (next.build && ("build" in patch || "unit" in patch)) {
                if (factor(next.build.recipe, next.unit, next.build.p) === null) next.build = undefined;
                else next.rate = unitRate(next.build, next.unit) ?? ("unit" in patch ? 0 : next.rate);
            }
            return next;
        })
    });
    const needed = materialList(boq.lines);

    // Choosing from the material list fills the description, unit and rate.
    const describe = (l: Line, text: string) => {
        const found = items.find((i) => i.label === text);
        if (!found) return update(l.id, { description: text });
        const unit = toUnit(found.unit);
        if (!unit) toast({ title: "Check the unit", description: `"${found.unit || "?"}" is not a BOQ unit, so the rate was not filled.` });
        update(l.id, { description: found.name, ...(unit ? { unit, rate: found.rate } : {}) });
    };

    const download = (make: typeof downloadPdf) =>
        make(boq).catch(() => toast({ title: "Download failed", description: "Please try again.", variant: "destructive" }));

    const saveFile = () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify({ type: "construction-boq", ...boq }, null, 2)], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url; a.download = "Construction BOQ.json"; a.click();
        URL.revokeObjectURL(url);
    };

    const openFile = async (file?: File) => {
        if (!file) return;
        try {
            const d = JSON.parse(await file.text());
            if (d.type !== "construction-boq" || !Array.isArray(d.lines)) throw new Error();
            onChange({ project: d.project || "", client: d.client || "", lines: d.lines.map((l: Partial<Line>) => newLine(l.build && !l.build.p ? { ...l, build: undefined } : l)), charges: { ...EMPTY_BOQ.charges, ...d.charges } });
        } catch {
            toast({ title: "Could not open this file", description: "Choose a BOQ saved from this page.", variant: "destructive" });
        }
    };

    const [openId, setOpenId] = useState("");
    const [step, setStep] = useState(1);
    const [search, setSearch] = useState("");
    const [pick, setPick] = useState({ group: 0, item: 0, kind: 0, room: "" });

    const items_ = ADD[pick.group][1], chosen = items_[pick.item], kinds = chosen[4] || [];
    const add = () => {
        const [label, section, unit, recipe] = chosen, kind = kinds[pick.kind];
        const line = newLine({ section, unit, description: label === "Other item" ? "" : [label, kind?.[0]].filter(Boolean).join(" "), location: pick.room, build: recipe ? newBuild(recipe, kind?.[1]) : undefined });
        setOpenId(recipe ? line.id : "");
        setSearch("");
        const kept = boq.lines.filter((l) => l.description || l.rate || l.length || l.build);
        onChange({ ...boq, lines: [...kept, line] });
    };
    const copy = (l: Line) => {
        const i = boq.lines.indexOf(l);
        onChange({ ...boq, lines: [...boq.lines.slice(0, i + 1), newLine({ ...l, id: newLine().id }), ...boq.lines.slice(i + 1)] });
    };

    const num = (l: Line, key: "nos" | "length" | "breadth" | "height" | "rate", label: string, off = false) => (
        <td className="px-1 py-2">
            <Input type="number" min={key === "nos" ? undefined : 0} aria-label={label} className="px-2 text-right" disabled={off} placeholder={off ? "" : "0"}
                value={off || !l[key] ? "" : l[key]}
                onChange={(e) => update(l.id, { [key]: key === "nos" ? Number(e.target.value) : Math.max(0, Number(e.target.value)) })} onWheel={(e) => e.currentTarget.blur()} />
        </td>
    );

    const ordered = boq.lines.filter((l) => `${l.description} ${l.location || ""} ${l.section}`.toLowerCase().includes(search.toLowerCase())).sort((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section));

    return (
        <div className="w-full min-w-0 space-y-4">
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background p-3 shadow-sm">
                <div className="flex flex-wrap gap-2">
                    {STEPS.map((s, i) => <Button key={s} size="sm" variant={step === i + 1 ? "default" : "ghost"} onClick={() => setStep(i + 1)}>{s}</Button>)}
                </div>
                <p className="text-sm">{boq.lines.length} item(s) · <span className="text-lg font-bold tabular-nums">₹{money(summary.total)}</span></p>
            </div>
            <div className="flex flex-wrap items-end justify-between gap-3">
                {step === 1 && <div className="grid w-full max-w-xl grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                        <Label className="text-xs">Project name</Label>
                        <Input value={boq.project} onChange={(e) => onChange({ ...boq, project: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                        <Label className="text-xs">Client</Label>
                        <Input value={boq.client || ""} onChange={(e) => onChange({ ...boq, client: e.target.value })} />
                    </div>
                    <Button className="sm:col-span-2 sm:justify-self-start" onClick={() => setStep(2)}>Next: add items</Button>
                </div>}
                <div className="ml-auto flex flex-wrap gap-2">
                    <Button variant="outline" asChild>
                        <label className="cursor-pointer">Open saved file
                            <input type="file" accept=".json" className="hidden" onChange={(e) => { openFile(e.target.files?.[0]); e.target.value = ""; }} />
                        </label>
                    </Button>
                    <Button variant="outline" onClick={saveFile}>Save to file</Button>
                    <Button onClick={() => download(downloadExcel)}>Download Excel</Button>
                    <Button onClick={() => download(downloadPdf)}>Download PDF</Button>
                </div>
            </div>

            {step === 2 && <>
                <Card>
                    <CardContent className="space-y-3 p-4">
                        <p className="text-sm font-semibold">Add an item</p>
                        <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-5">
                            <div className="space-y-1">
                                <Label className="text-xs">Category</Label>
                                <select aria-label="Category" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={pick.group} onChange={(e) => setPick({ ...pick, group: Number(e.target.value), item: 0, kind: 0 })}>
                                    {ADD.map(([g], i) => <option key={g} value={i}>{g}</option>)}
                                </select>
                            </div>
                            <div className="space-y-1">
                                <Label className="text-xs">Item</Label>
                                <select aria-label="Item" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={pick.item} onChange={(e) => setPick({ ...pick, item: Number(e.target.value), kind: 0 })}>
                                    {items_.map((t, i) => <option key={t[0]} value={i}>{t[0]}</option>)}
                                </select>
                            </div>
                            <div className="space-y-1">
                                <Label className="text-xs">Type / size</Label>
                                <select aria-label="Type / size" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={pick.kind} onChange={(e) => setPick({ ...pick, kind: Number(e.target.value) })}>
                                    {kinds.length ? kinds.map(([k], i) => <option key={k} value={i}>{k}</option>) : <option value={0}>Standard</option>}
                                </select>
                            </div>
                            <div className="space-y-1">
                                <Label className="text-xs">Floor / room</Label>
                                <Input list="boq-rooms" placeholder="Choose or type" value={pick.room} onChange={(e) => setPick({ ...pick, room: e.target.value })} />
                                <datalist id="boq-rooms">{["Ground floor", "First floor", "Terrace", "Hall", "Bedroom", "Kitchen", "Toilet"].map((r) => <option key={r} value={r} />)}</datalist>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <Button onClick={add}>+ Add item</Button>
                                <Button variant="outline" onClick={() => {
                                    const line = newLine({ section: SECTIONS[11], location: pick.room, build: newBuild("custom") });
                                    onChange({ ...boq, lines: [...boq.lines, line] });
                                    setOpenId(line.id); setSearch("");
                                }}>+ My own item</Button>
                            </div>
                        </div>
                        <Input placeholder="Search items by description, room or section" aria-label="Search items" value={search} onChange={(e) => setSearch(e.target.value)} />
                        <p className="text-xs text-muted-foreground">Type sizes in the table (metres for sqm and cum, feet for sqft and cft). Press the arrow for materials, rates and openings. For steel, Length is the cut length in metres.</p>
                    </CardContent>
                </Card>

                <Card>
                    <CardContent className="overflow-x-auto p-0">
                        <table className="w-full min-w-[1040px] table-fixed text-sm">
                            <thead className="bg-muted/50 text-muted-foreground">
                                <tr>
                                    {([["", "w-20"], ["Description", "text-left"], ["Unit", "w-20"], ["Nos", "w-16"], ["Length", "w-20"], ["Breadth", "w-20"], ["Height", "w-20"],
                                    ["Quantity", "w-24 text-right"], ["Rate", "w-24"], ["Amount", "w-28 text-right"], ["", "w-12"]] as const).map(([h, c], i) => (
                                        <th key={i} className={`px-2 py-2 font-medium ${c}`}>{h}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {!ordered.length && <tr><td colSpan={11} className="p-6 text-center text-muted-foreground">No items yet. Add one from the buttons above.</td></tr>}
                                {ordered.map((l, i) => {
                                    const d = dimensionsFor(l.unit);
                                    const open = openId === l.id;
                                    return (
                                        <Fragment key={l.id}>
                                            {l.section !== ordered[i - 1]?.section && <tr className="border-t bg-muted/30"><td colSpan={11} className="px-3 py-1.5 font-semibold">{l.section}</td></tr>}
                                            <tr className="border-t">
                                                <td className="whitespace-nowrap text-center">
                                                    <Button variant="ghost" size="icon" aria-expanded={open} aria-label="Materials and options" title="Materials and options" onClick={() => setOpenId(open ? "" : l.id)}>
                                                        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                                                    </Button>
                                                    <Button variant="ghost" size="icon" className="text-destructive" title="Delete item" aria-label="Delete line" onClick={() => onChange({ ...boq, lines: boq.lines.filter((x) => x.id !== l.id) })}><Trash2 className="h-4 w-4" /></Button>
                                                </td>
                                                <td className="px-1 py-2"><Input aria-label="Description" placeholder="Describe the work" title={l.description} value={l.description} onChange={(e) => update(l.id, { description: e.target.value })} /></td>
                                                <td className="px-1">
                                                    <select aria-label="Unit" className="h-9 w-full rounded-md border bg-background px-1" value={l.unit} onChange={(e) => update(l.id, { unit: e.target.value as Unit })}>
                                                        {UNITS.map((u) => <option key={u}>{u}</option>)}
                                                    </select>
                                                </td>
                                                {num(l, "nos", "Nos")}
                                                {num(l, "length", "Length", d < 1 && l.build?.recipe !== "steel")}
                                                {num(l, "breadth", "Breadth", d < 2)}
                                                {num(l, "height", "Height", d < 2)}
                                                <td className="px-2 text-right tabular-nums">{quantity(l).toFixed(2)}</td>
                                                {num(l, "rate", "Rate")}
                                                <td className="px-2 text-right font-semibold tabular-nums">{money(amount(l))}</td>
                                                <td className="whitespace-nowrap">
                                                    <Button variant="ghost" size="icon" aria-label="Copy line" onClick={() => copy(l)}><Copy className="h-4 w-4" /></Button>
                                                </td>
                                            </tr>
                                            {open && (
                                                <tr className="bg-muted/20">
                                                    <td />
                                                    <td colSpan={10} className="space-y-3 py-3 pr-4">
                                                        <div className="flex flex-wrap items-end gap-3">
                                                            <div className="space-y-1"><Label className="text-xs">Floor / room</Label><Input value={l.location || ""} onChange={(e) => update(l.id, { location: e.target.value })} /></div>
                                                            {l.nos > 0 && <Button variant="outline" onClick={() => {
                                                                const opening = newLine({ ...l, id: newLine().id, nos: -1, length: 0, breadth: 0, height: 0, description: `Opening in ${l.description}` });
                                                                onChange({ ...boq, lines: [...boq.lines, opening] });
                                                                setOpenId(opening.id);
                                                            }}>Deduct an opening</Button>}
                                                            <div className="space-y-1">
                                                                <Label className="text-xs">Section</Label>
                                                                <select className="block h-9 rounded-md border bg-background px-2" value={l.section} onChange={(e) => update(l.id, { section: e.target.value })}>
                                                                    {SECTIONS.map((x) => <option key={x}>{x}</option>)}
                                                                </select>
                                                            </div>
                                                            <MaterialPicker items={items} onPick={(label) => describe(l, label)}>
                                                                <Button variant="outline">Use an item from the material list</Button>
                                                            </MaterialPicker>
                                                        </div>
                                                        <Breakdown line={l} items={items} onChange={(build) => update(l.id, { build })} />
                                                        {l.allIn && <p className="text-xs text-muted-foreground">Rate already includes overhead and profit, so they are not added again.</p>}
                                                    </td>
                                                </tr>
                                            )}
                                        </Fragment>
                                    );
                                })}
                            </tbody>
                        </table>
                    </CardContent>
                </Card>

                <Button onClick={() => setStep(3)}>Next: review</Button>
            </>}

            {step === 3 && <>
                <Card>
                    <CardHeader className="pb-3"><CardTitle className="text-base">Calculation review</CardTitle></CardHeader>
                    <CardContent className="grid gap-3 text-sm md:grid-cols-2">
                        {boq.lines.map((l) => (
                            <div key={l.id} className="rounded-md border p-3">
                                <p className="font-semibold">{l.description || "Unnamed item"} {l.location && `· ${l.location}`}</p>
                                {steps(l).map((s) => <p key={s} className="text-muted-foreground">{s}</p>)}
                                {!l.rate && <p className="text-destructive">No rate yet, so the total is incomplete.</p>}
                            </div>
                        ))}
                    </CardContent>
                </Card>
                <div className="grid items-start gap-4 lg:grid-cols-2">
                    <Card>
                        <CardHeader className="pb-3"><CardTitle className="text-base">Summary (INR)</CardTitle></CardHeader>
                        <CardContent className="space-y-3 text-sm">
                            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                                {([["overheadPct", "Overhead %"], ["contingencyPct", "Contingency %"], ["profitPct", "Profit %"], ["gstPct", "GST %"]] as const).map(([key, label]) => (
                                    <div key={key} className="space-y-1">
                                        <Label className="text-xs">{label}</Label>
                                        <Input type="number" min={0} value={boq.charges[key] || 0} onChange={(e) => onChange({ ...boq, charges: { ...boq.charges, [key]: Math.max(0, Number(e.target.value)) } })} />
                                    </div>
                                ))}
                            </div>
                            <label className="flex items-center gap-2"><input type="checkbox" checked={!!boq.charges.marginMode} onChange={(e) => onChange({ ...boq, charges: { ...boq.charges, marginMode: e.target.checked } })} /> Treat profit % as margin on selling price</label>
                            {[...summary.sections, ["Subtotal", summary.subtotal], ["Overhead", summary.overhead], ["Contingency", summary.contingency], ["Profit", summary.profit], ["GST", summary.gst], ["Total", summary.total]].map(([label, value]) => (
                                <div key={String(label)} className="flex justify-between gap-3 border-b pb-1">
                                    <span>{label}</span><span className="font-semibold tabular-nums">{money(Number(value))}</span>
                                </div>
                            ))}
                        </CardContent>
                    </Card>

                    {needed.length > 0 && (
                        <Card>
                            <CardHeader className="pb-3"><CardTitle className="text-base">Materials needed for this BOQ</CardTitle></CardHeader>
                            <CardContent className="space-y-2 text-sm">
                                {needed.map((r) => (
                                    <div key={r.name + r.unit} className="flex justify-between gap-3 border-b pb-1">
                                        <span>{r.name}</span><span className="font-semibold tabular-nums">{money(r.qty)} {r.unit}</span>
                                    </div>
                                ))}
                            </CardContent>
                        </Card>
                    )}
                </div>
            </>}
        </div>
    );
}