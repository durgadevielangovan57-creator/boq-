import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { Layout } from "@/components/layout/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/lib/auth-context";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { DEFAULTS, calculate, describe, validate, type Inputs, type RateKey } from "./engine";
import { EXAMPLE_RATES, rateInUom } from "./rates";
import { ChevronDown } from "lucide-react";
import { downloadPdf } from "./exports";
import { MaterialPicker } from "./MaterialPicker";
import { ConstructionBoq, EMPTY_BOQ, newLine, type BoqState } from "./ConstructionBoq";

// New, self-contained feature. It only reads the material list and saves nothing to the database.

interface Material { id: string; name: string; unit: string | null; rate: string | number | null; shop_name: string | null; brandName?: string | null; }

const ALLOWED_ROLES = ["admin", "software_team"];

const FIELDS: { title: string; items: [keyof Inputs, string][] }[] = [
    { title: "Size (mm)", items: [["W", "Width"], ["H", "Height"], ["D", "Depth"], ["T", "Carcass thickness"], ["B", "Back thickness"], ["Ts", "Shutter thickness"]] },
    { title: "Construction", items: [["quantity", "Cabinets"], ["P", "Partitions"], ["S", "Shelves per bay"], ["N", "Shutters"], ["G", "Door gap"], ["C", "Shelf front clearance"], ["F", "Shelf side clearance"], ["hingesPerDoor", "Hinges per door"], ["legs", "Legs per cabinet"]] },
    { title: "Costing", items: [["wastePct", "Waste %"], ["faceGlueKgPerSqft", "Face adhesive kg/sqft"], ["edgeGlueKgPerM", "Edge adhesive kg/m"], ["labourPerSqft", "Labour per sqft"], ["otherDirect", "Transport and other"], ["overheadPct", "Overhead %"], ["pricePct", "Markup / margin %"], ["discountPct", "Discount %"], ["taxPct", "Tax %"]] },
];

const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function FurnitureEstimator() {
    const { user } = useAuth();
    const { toast } = useToast();
    const [inputs, setInputs] = useState<Inputs>(DEFAULTS);
    const [rates, setRates] = useState<Record<RateKey, number>>(EXAMPLE_RATES);
    const [names, setNames] = useState<Partial<Record<RateKey, string>>>({});
    const [edited, setEdited] = useState<Partial<Record<RateKey, boolean>>>({});
    const [grade, setGrade] = useState("BWP");
    const [materials, setMaterials] = useState<Material[]>([]);
    const [tab, setTab] = useState<"boq" | "cabinet">("boq");
    const [boq, setBoq] = useState<BoqState>(EMPTY_BOQ);
    const allowed = !!user && ALLOWED_ROLES.includes(user.role || "");

    useEffect(() => {
        if (!allowed) return;
        apiFetch("/api/materials")
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((d) => setMaterials(d.materials || []))
            .catch(() => toast({ title: "Could not load materials", description: "You can still type rates in.", variant: "destructive" }));
    }, [allowed]);

    const errors = validate(inputs);
    const result = useMemo(() => (errors.length ? null : calculate(inputs, rates)), [inputs, rates, errors.length]);
    const description = errors.length ? "" : describe(inputs, grade, names);
    const examples = result?.lines.filter((l) => !edited[l.key]).length ?? 0;

    const items = useMemo(() => materials.map((m) => ({
        label: optionLabel(m), name: m.name, unit: m.unit || "", rate: Number(m.rate) || 0,
        brand: m.brandName || "", shop: m.shop_name || ""
    })), [materials]);

    if (!allowed) {
        return <Layout><p className="text-sm text-muted-foreground">This page is available to admin and software team users.</p></Layout>;
    }

    const set = (key: keyof Inputs, value: unknown) => setInputs((v) => ({ ...v, [key]: value }));

    const setRate = (key: RateKey, rate: number, name?: string) => {
        setRates((v) => ({ ...v, [key]: rate }));
        setNames((v) => ({ ...v, [key]: name }));
        setEdited((v) => ({ ...v, [key]: true }));
    };

    const pick = (key: RateKey, uom: string, label: string) => {
        const found = materials.find((m) => optionLabel(m) === label);
        if (!found) return false;
        const converted = rateInUom(Number(found.rate), found.unit || "", uom);
        if (!found.rate || converted === null) {
            toast({ title: "Rate not filled", description: `${found.name} is priced per "${found.unit || "?"}", but this line needs ${uom}. Type the rate instead.`, variant: "destructive" });
            return false;
        }
        setRate(key, converted, found.name);
        return true;
    };

    const addToBoq = () => {
        if (!result || examples > 0) return;
        const { selling, discount } = result.costs;
        const line = newLine({
            section: "Carpentry & Furniture", description, unit: "sqft", nos: inputs.quantity,
            length: +(inputs.W / 304.8).toFixed(4), height: +(inputs.H / 304.8).toFixed(4), rate: +((selling - discount) / result.elevation).toFixed(2), allIn: true
        });
        const kept = boq.lines.filter((l) => l.description || l.rate);
        setBoq({ ...boq, lines: [...kept, line] });
        setTab("boq");
    };

    const exportPdf = () => {
        if (!result || examples > 0) return;
        const { selling, discount } = result.costs;
        const line = newLine({
            section: "Carpentry & Furniture", description, unit: "sqft", nos: inputs.quantity,
            length: +(inputs.W / 304.8).toFixed(4), height: +(inputs.H / 304.8).toFixed(4), rate: +((selling - discount) / result.elevation).toFixed(2), allIn: true
        });
        downloadPdf({ project: boq.project, client: boq.client, lines: [line], charges: { overheadPct: 0, profitPct: 0, gstPct: inputs.taxPct } })
            .catch(() => toast({ title: "Download failed", description: "Please try again.", variant: "destructive" }));
    };

    const exportExcel = () => {
        if (!result) return;
        const book = XLSX.utils.book_new();
        const add = (name: string, rows: Record<string, unknown>[]) => XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), name);
        add("Cutting list", result.panels.map((p) => ({ Part: p.part, "Length mm": p.length, "Width mm": p.width, "Thickness mm": p.thickness, Qty: p.qty, "Net sqft": p.sqft })));
        add("Materials", result.lines.map((l) => ({ Item: l.label, Material: names[l.key] || "", UOM: l.uom, Net: l.net, "With waste": l.est, Rate: l.rate, Amount: l.amount, "Rate source": edited[l.key] ? "Selected or typed" : "Spec example" })));
        add("Cost", Object.entries(result.costs).map(([k, v]) => ({ Item: k, "Amount INR": v })));
        add("BOQ", [{ Description: description, UOM: "sqft", Quantity: result.elevation, Rate: result.costs.rate, Amount: result.costs.selling, "Total after discount and tax": result.costs.total }]);
        XLSX.writeFile(book, "KIT-01 estimate.xlsx");
    };

    const saveFile = () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify({ template: "KIT-01", inputs, rates, names, edited, grade }, null, 2)], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url; a.download = "KIT-01 estimate.json"; a.click();
        URL.revokeObjectURL(url);
    };

    const openFile = async (file?: File) => {
        if (!file) return;
        try {
            const d = JSON.parse(await file.text());
            if (d.template !== "KIT-01") throw new Error();
            setInputs({ ...DEFAULTS, ...d.inputs }); setRates({ ...EXAMPLE_RATES, ...d.rates });
            setNames(d.names || {}); setEdited(d.edited || {}); setGrade(d.grade || "BWP");
        } catch {
            toast({ title: "Could not open this file", description: "Choose a KIT-01 estimate saved from this page.", variant: "destructive" });
        }
    };

    const check = (key: "handles" | "leftExposed" | "rightExposed" | "hiddenSidesInner", label: string) => (
        <label key={key} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={inputs[key]} onChange={(e) => set(key, e.target.checked)} /> {label}
        </label>
    );

    return (
        <Layout>
            <div className="w-full min-w-0 max-w-7xl mx-auto space-y-4">
                <div>
                    <h1 className="text-2xl font-bold">BOQ Estimator</h1>
                    <p className="text-sm text-muted-foreground">Estimate only. Nothing is saved to the database, so use "Save to file" before leaving.</p>
                </div>
                <div className="flex gap-2">
                    <Button variant={tab === "boq" ? "default" : "outline"} onClick={() => setTab("boq")}>Construction BOQ</Button>
                    <Button variant={tab === "cabinet" ? "default" : "outline"} onClick={() => setTab("cabinet")}>Kitchen base cabinet</Button>
                </div>

                {tab === "boq" ? (
                    <ConstructionBoq boq={boq} onChange={setBoq}
                        items={items} />
                ) : (
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-end justify-between gap-3">
                            <div>
                                <h2 className="text-lg font-bold">Kitchen base shutter cabinet (KIT-01)</h2>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <Button variant="outline" asChild>
                                    <label className="cursor-pointer">Open saved file
                                        <input type="file" accept=".json" className="hidden" onChange={(e) => { openFile(e.target.files?.[0]); e.target.value = ""; }} />
                                    </label>
                                </Button>
                                <Button variant="outline" onClick={saveFile}>Save to file</Button>
                                <Button variant="outline" onClick={exportExcel} disabled={!result}>Download Excel</Button>
                                <Button variant="outline" onClick={exportPdf} disabled={!result || examples > 0} title={examples > 0 ? "Replace the example rates first" : undefined}>Download PDF</Button>
                                <Button onClick={addToBoq} disabled={!result || examples > 0} title={examples > 0 ? "Replace the example rates first" : undefined}>Add to BOQ</Button>
                            </div>
                        </div>

                        <div className="grid gap-4 lg:grid-cols-3">
                            {FIELDS.map((group) => (
                                <Card key={group.title}>
                                    <CardHeader className="pb-3"><CardTitle className="text-base">{group.title}</CardTitle></CardHeader>
                                    <CardContent className="grid grid-cols-2 gap-3">
                                        {group.items.map(([key, label]) => (
                                            <div key={key} className="space-y-1">
                                                <Label className="text-xs">{label}</Label>
                                                <Input type="number" min={0} value={Number.isNaN(inputs[key] as number) ? "" : (inputs[key] as number)}
                                                    onChange={(e) => set(key, e.target.value === "" ? NaN : Number(e.target.value))}
                                                    onWheel={(e) => e.currentTarget.blur()} />
                                            </div>
                                        ))}
                                        {group.title === "Construction" && (
                                            <div className="col-span-2 space-y-2">
                                                {check("handles", "Add handles")}
                                                {check("leftExposed", "Left side is exposed")}
                                                {check("rightExposed", "Right side is exposed")}
                                                {check("hiddenSidesInner", "Use inner laminate on hidden sides")}
                                            </div>
                                        )}
                                        {group.title === "Size (mm)" && (
                                            <div className="space-y-1 col-span-2">
                                                <Label className="text-xs">Plywood grade (for the description)</Label>
                                                <Input value={grade} onChange={(e) => setGrade(e.target.value)} />
                                            </div>
                                        )}
                                        {group.title === "Costing" && (
                                            <div className="space-y-1">
                                                <Label className="text-xs">Price by</Label>
                                                <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={inputs.priceMode} onChange={(e) => set("priceMode", e.target.value)}>
                                                    <option value="markup">Markup</option>
                                                    <option value="margin">Margin</option>
                                                </select>
                                            </div>
                                        )}
                                    </CardContent>
                                </Card>
                            ))}
                        </div>

                        {errors.map((e) => <p key={e} className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{e}</p>)}

                        {result && (
                            <>
                                {result.warnings.map((w) => <p key={w} className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{w}</p>)}
                                {examples > 0 && (
                                    <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                                        {examples} rate(s) are still the spec's example figures, not market rates. Pick a material or type your rate.
                                    </p>
                                )}

                                <Card>
                                    <CardHeader className="pb-3"><CardTitle className="text-base">Materials and rates</CardTitle></CardHeader>
                                    <CardContent className="overflow-x-auto">
                                        <Table>
                                            <TableHeader><TableRow>
                                                <TableHead>Item</TableHead><TableHead className="w-[320px] min-w-[260px]">From material list</TableHead>
                                                <TableHead>Net</TableHead><TableHead>With waste</TableHead><TableHead className="min-w-[110px]">Rate</TableHead><TableHead className="text-right">Amount</TableHead>
                                            </TableRow></TableHeader>
                                            <TableBody>
                                                {result.lines.map((l) => (
                                                    <TableRow key={l.key}>
                                                        <TableCell className="font-medium">{l.label}</TableCell>
                                                        <TableCell>
                                                            <MaterialPicker items={items} onPick={(label) => pick(l.key, l.uom, label)}>
                                                                <Button variant="outline" className="w-full max-w-[320px] justify-between gap-2 font-normal">
                                                                    <span className={`truncate ${names[l.key] ? "" : "text-muted-foreground"}`}>{names[l.key] || "Select material"}</span>
                                                                    <ChevronDown className="h-4 w-4 shrink-0 opacity-60" />
                                                                </Button>
                                                            </MaterialPicker>
                                                        </TableCell>
                                                        <TableCell className="tabular-nums">{l.net.toFixed(2)} {l.uom}</TableCell>
                                                        <TableCell className="tabular-nums">{l.est.toFixed(2)}</TableCell>
                                                        <TableCell>
                                                            <Input type="number" min={0} value={rates[l.key]} onChange={(e) => setRate(l.key, Math.max(0, Number(e.target.value)))} onWheel={(e) => e.currentTarget.blur()} />
                                                            {!edited[l.key] && <p className="mt-1 text-xs text-amber-700">Example</p>}
                                                        </TableCell>
                                                        <TableCell className="text-right tabular-nums">{money(l.amount)}</TableCell>
                                                    </TableRow>
                                                ))}
                                            </TableBody>
                                        </Table>
                                    </CardContent>
                                </Card>

                                <div className="grid gap-4 lg:grid-cols-3">
                                    <Card className="lg:col-span-2">
                                        <CardHeader className="pb-3"><CardTitle className="text-base">Cutting list</CardTitle></CardHeader>
                                        <CardContent className="overflow-x-auto">
                                            <Table>
                                                <TableHeader><TableRow><TableHead>Part</TableHead><TableHead>Cut size (mm)</TableHead><TableHead>Thickness</TableHead><TableHead>Qty</TableHead><TableHead className="text-right">Net sqft</TableHead></TableRow></TableHeader>
                                                <TableBody>
                                                    {result.panels.map((p) => (
                                                        <TableRow key={p.part}>
                                                            <TableCell className="font-medium">{p.part}</TableCell>
                                                            <TableCell className="tabular-nums">{+p.length.toFixed(1)} x {+p.width.toFixed(1)}</TableCell>
                                                            <TableCell>{p.thickness}</TableCell><TableCell>{p.qty}</TableCell>
                                                            <TableCell className="text-right tabular-nums">{p.sqft.toFixed(3)}</TableCell>
                                                        </TableRow>
                                                    ))}
                                                </TableBody>
                                            </Table>
                                        </CardContent>
                                    </Card>
                                    <Card>
                                        <CardHeader className="pb-3"><CardTitle className="text-base">Cost (INR)</CardTitle></CardHeader>
                                        <CardContent className="space-y-2 text-sm">
                                            {([["Material", result.costs.material], ["Labour", result.costs.labour], ["Transport and other", result.costs.other], ["Overhead", result.costs.overhead],
                                            ["Total cost", result.costs.cost], ["Selling price", result.costs.selling], ["Discount", result.costs.discount], ["Tax", result.costs.tax],
                                            ["Final total", result.costs.total], ["Selling rate per sqft", result.costs.rate]] as [string, number][]).map(([label, value]) => (
                                                <div key={label} className="flex justify-between gap-3 border-b pb-1">
                                                    <span>{label}</span><span className="font-semibold tabular-nums">{money(value)}</span>
                                                </div>
                                            ))}
                                        </CardContent>
                                    </Card>
                                </div>

                                <Card>
                                    <CardHeader className="flex flex-row items-center justify-between pb-3">
                                        <CardTitle className="text-base">BOQ description ({result.elevation.toFixed(3)} sqft)</CardTitle>
                                        <Button variant="outline" size="sm" onClick={() => navigator.clipboard?.writeText(description).then(() => toast({ title: "Copied" })).catch(() => toast({ title: "Could not copy", description: "Select the text and copy it.", variant: "destructive" }))}>Copy</Button>
                                    </CardHeader>
                                    <CardContent><p className="text-sm leading-relaxed">{description}</p></CardContent>
                                </Card>
                            </>
                        )}
                    </div>
                )}
            </div>
        </Layout>
    );
}

function optionLabel(m: Material) {
    return [m.name, m.brandName, m.shop_name, m.rate ? `₹${m.rate}/${m.unit || "?"}` : null, m.id.slice(0, 4)].filter(Boolean).join(" | ");
}