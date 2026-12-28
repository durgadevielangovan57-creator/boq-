import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { MaterialPicker, type PickItem } from "./MaterialPicker";
import type { Line } from "./boq";
import { RECIPES, factor, newBuild, params, problem, setParam, priceIn, totalQty, unitRate, type Build, type Mat } from "./recipes";

export function Breakdown({ line, items, onChange }: { line: Line; items: PickItem[]; onChange: (b?: Build) => void }) {
    const { toast } = useToast();
    const usable = Object.keys(RECIPES).filter((k) => factor(k, line.unit) !== null);
    const b = line.build;
    if (!usable.length) return <p className="text-xs text-muted-foreground">To work out materials, set the unit to sqft, sqm, cft, cum or kg.</p>;

    const setMat = (i: number, patch: Partial<Mat>) => b && onChange({ ...b, mats: b.mats.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
    const pick = (i: number, label: string) => {
        const item = items.find((x) => x.label === label);
        if (!item || !b) return;
        const rate = priceIn(item.rate, item.unit, b.mats[i].unit);
        if (rate === null) return toast({ title: "Rate not filled", description: `${item.name} is priced per "${item.unit || "?"}", but this needs ${b.mats[i].unit}. Type the rate instead.`, variant: "destructive" });
        setMat(i, { rate, from: item.name });
    };
    const field = (value: number, label: string, set: (n: number) => void) => (
        <Input type="number" min={0} aria-label={label} className="w-24" value={value || ""} placeholder="0"
            onChange={(e) => set(Math.max(0, Number(e.target.value)))} onWheel={(e) => e.currentTarget.blur()} />
    );

    const addMat = (name: string, unit: Mat["unit"]) => b && onChange({ ...b, mats: [...b.mats, { name, unit, per: 0, rate: 0, own: true }] });
    const removeMat = (i: number) => b && onChange({ ...b, mats: b.mats.filter((_, j) => j !== i), off: b.mats[i].own ? b.off : [...(b.off || []), b.mats[i].name] });
    // Small items with no standard quantity in the workbook: the user enters how much.
    const SMALL: Record<string, [string, Mat["unit"]][]> = {
        brick: [["Water", "ltr"], ["Wall ties", "nos"]], aac: [["Reinforcing mesh", "sqm"], ["Wall ties", "nos"]],
        pcc: [["Shuttering", "sqm"]], rcc20: [["Shuttering", "sqm"], ["Shuttering oil", "ltr"], ["Cover blocks", "nos"]],
        steel: [["Binding wire", "kg"], ["Cover blocks", "nos"]], plaster: [["Water", "ltr"], ["Reinforcing mesh", "sqm"], ["Bonding agent", "kg"]],
        tile: [["Grout", "kg"], ["Spacers", "nos"]], paint: [["Sanding paper", "nos"], ["Masking tape", "nos"]], waterproof: [["Primer", "ltr"], ["Reinforcing mesh", "sqm"], ["Sealant", "nos"]],
    };

    return (
        <div className="space-y-3 border-t pt-3">
            <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                    <Label className="text-xs">Work out materials for</Label>
                    <select className="h-9 rounded-md border bg-background px-2 text-sm" value={b?.recipe || ""}
                        onChange={(e) => onChange(e.target.value ? newBuild(e.target.value) : undefined)}>
                        <option value="">None (type the rate)</option>
                        {usable.map((k) => <option key={k} value={k}>{RECIPES[k].label}</option>)}
                    </select>
                </div>
                {b && Object.entries(params(b)).map(([key, v]) => (
                    <div key={key} className="space-y-1"><Label className="text-xs">{(RECIPES[b.recipe].names as Record<string, string>)[key]}</Label>
                        {field(v, key, (n) => onChange(setParam(b, key, n)))}</div>
                ))}
                {b?.recipe === "rcc20" && <div className="space-y-1"><Label className="text-xs">Approved mix reference</Label><Input value={b.ref || ""} onChange={(e) => onChange({ ...b, ref: e.target.value })} /></div>}
                {b && <div className="space-y-1"><Label className="text-xs">Wastage %</Label>{field(b.wastePct, "Wastage %", (wastePct) => onChange({ ...b, wastePct }))}</div>}
                {b && <div className="space-y-1"><Label className="text-xs">Labour per {line.unit}</Label>{field(b.labour, "Labour rate", (labour) => onChange({ ...b, labour }))}</div>}
            </div>
            {b && problem(b) && <p className="text-xs text-destructive">{problem(b)}</p>}
            {b && (
                <div className="overflow-x-auto">
                    <table className="w-full min-w-[640px] text-sm">
                        <thead><tr className="text-left text-muted-foreground">
                            <th className="py-1 font-medium">Material</th>
                            <th className="font-medium">Per {RECIPES[b.recipe].base}</th>
                            <th className="font-medium">Total needed</th>
                            <th className="font-medium">Rate</th>
                            <th />
                        </tr></thead>
                        <tbody>
                            {b.mats.map((x, i) => (
                                <tr key={i} className="border-t">
                                    <td className="py-2 pr-3">{x.own ? <Input aria-label="Material name" className="w-48" value={x.name} onChange={(e) => setMat(i, { name: e.target.value })} /> : x.name}{x.from && <span className="block max-w-[260px] truncate text-xs text-muted-foreground">{x.from}</span>}</td>
                                    <td>{field(x.per, `${x.name} quantity`, (per) => setMat(i, { per }))}</td>
                                    <td className="tabular-nums">{totalQty(line, x).toFixed(2)} {x.unit}</td>
                                    <td>{field(x.rate, `${x.name} rate`, (rate) => setMat(i, { rate, from: undefined }))}</td>
                                    <td className="text-right">
                                        <MaterialPicker items={items} onPick={(label) => pick(i, label)}><Button variant="outline" size="sm">Pick material</Button></MaterialPicker>
                                        <Button variant="ghost" size="sm" className="text-destructive" onClick={() => removeMat(i)}>Delete</Button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <div className="flex flex-wrap gap-2 pt-2">
                        <Button variant="outline" size="sm" onClick={() => addMat("New material", "nos")}>+ Add material</Button>
                        {(SMALL[b.recipe] || []).filter(([n]) => !b.mats.some((x) => x.name === n)).map(([n, u]) => <Button key={n} variant="ghost" size="sm" onClick={() => addMat(n, u)}>+ {n} ({u})</Button>)}
                    </div>
                    {unitRate(b, line.unit) === null && <p className="pt-2 text-xs text-amber-700">Fill every material rate to update the line rate.</p>}
                </div>
            )}
        </div>
    );
}