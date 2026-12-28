import { quantity, type Line } from "./boq";

/** Thumb-rule quantities per 1 sqm (area work) or 1 cum (volume work). Every figure is editable on screen. */
export type MatUnit = "bag" | "cum" | "kg" | "nos" | "sqm" | "ltr";
export interface Mat { name: string; unit: MatUnit; per: number; rate: number; from?: string; own?: boolean; }
export interface Build { recipe: string; mats: Mat[]; labour: number; wastePct: number; p?: Record<string, number>; ref?: string; off?: string[]; }

const BAG_KG = 50;
const m = (name: string, unit: MatUnit, per: number): Mat => ({ name, unit, per: +per.toFixed(6), rate: 0 });
type P = Record<string, number>;
const mortar = (wet: number, p: P) => {
    const dry = wet * p.dry;
    return [m("Cement", "bag", ((dry / (1 + p.parts)) * p.density) / BAG_KG), m("Sand", "cum", (dry * p.parts) / (1 + p.parts))];
};
const units = (p: P) => 1 / (((p.l + p.j) / 1000) * ((p.h + p.j) / 1000)); // per sqm of single-leaf wall
const mix = { dry: 1.33, density: 1440 };

// Methods follow the CTI civil workbook: quantities come from sizes. `defaults` are its starting values.
export const RECIPES: Record<string, { label: string; base: "sqm" | "cum"; defaults: P; names: P | Record<string, string>; waste: number; mats: (p: P) => Mat[] }> = {
    brick: {
        label: "Brick / fly ash wall", base: "sqm", waste: 0, defaults: { l: 190, h: 90, w: 90, j: 10, unitWaste: 5, mortarWaste: 10, parts: 6, ...mix }, names: { unitWaste: "Brick waste %", mortarWaste: "Mortar waste %", l: "Brick length mm", h: "Brick height mm", w: "Wall thickness mm", j: "Joint mm", parts: "Sand parts (1:x)", dry: "Dry factor", density: "Cement kg/cum" },
        mats: (p) => [m("Bricks", "nos", units(p) * (1 + p.unitWaste / 100)), ...mortar((p.w / 1000) * (1 - units(p) * (p.l / 1000) * (p.h / 1000)) * (1 + p.mortarWaste / 100), p)]
    },
    aac: {
        label: "AAC block wall", base: "sqm", waste: 0, defaults: { l: 600, h: 200, w: 100, j: 3, unitWaste: 5, adhesive: 4, adhesiveWaste: 10 }, names: { unitWaste: "Block waste %", adhesiveWaste: "Adhesive waste %", l: "Block length mm", h: "Block height mm", w: "Wall thickness mm", j: "Joint mm", adhesive: "Adhesive kg/sqm" },
        mats: (p) => [m("AAC blocks", "nos", units(p) * (1 + p.unitWaste / 100)), m("Block adhesive", "kg", p.adhesive * (1 + p.adhesiveWaste / 100))]
    },
    pcc: {
        label: "PCC (nominal mix)", base: "cum", waste: 3, defaults: { c: 1, s: 3, a: 6, dry: 1.54, density: 1440, wc: 0.55 }, names: { wc: "Water-cement ratio", c: "Cement parts", s: "Sand parts", a: "Aggregate parts", dry: "Dry factor", density: "Cement kg/cum" },
        mats: (p) => { const k = p.dry / (p.c + p.s + p.a); return [m("Cement", "bag", (k * p.c * p.density) / BAG_KG), m("Sand", "cum", k * p.s), m("Coarse aggregate", "cum", k * p.a), m("Water", "ltr", k * p.c * p.density * p.wc)]; }
    },
    rcc20: {
        label: "RCC (approved mix design)", base: "cum", waste: 3, defaults: { cement: 0, sand: 0, agg: 0, water: 0, admix: 0 }, names: { admix: "Admixture kg/cum", cement: "Cement kg/cum", sand: "Sand kg/cum", agg: "Aggregate kg/cum", water: "Water L/cum" },
        mats: (p) => [m("Cement", "bag", p.cement / BAG_KG), m("Sand (by weight)", "kg", p.sand), m("Aggregate (by weight)", "kg", p.agg), m("Water", "ltr", p.water), m("Admixture", "kg", p.admix)]
    },
    steel: { label: "Reinforcement (BBS)", base: "kg" as "cum", waste: 3, defaults: { dia: 12 }, names: { dia: "Bar diameter mm" }, mats: (p) => [m(`Steel ${p.dia} mm`, "kg", 1)] },
    plaster: { label: "Cement plaster", base: "sqm", waste: 10, defaults: { t: 12, parts: 4, ...mix }, names: { t: "Thickness mm", parts: "Sand parts (1:x)", dry: "Dry factor", density: "Cement kg/cum" }, mats: (p) => mortar(p.t / 1000, p) },
    tile: { label: "Floor tiling (adhesive)", base: "sqm", waste: 10, defaults: { adhesive: 4 }, names: { adhesive: "Adhesive kg/sqm" }, mats: (p) => [m("Tiles", "sqm", 1), m("Tile adhesive", "kg", p.adhesive)] },
    paint: {
        label: "Putty, primer and paint", base: "sqm", waste: 10, defaults: { putty: 1.2, primerCov: 10, cov: 12, coats: 2 }, names: { putty: "Putty kg/sqm", primerCov: "Primer sqm/L", cov: "Paint sqm/L/coat", coats: "Paint coats" },
        mats: (p) => [m("Wall putty", "kg", p.putty), m("Primer", "ltr", p.primerCov > 0 ? 1 / p.primerCov : 0), m("Paint", "ltr", p.cov > 0 ? p.coats / p.cov : 0)]
    },
    custom: { label: "My own materials", base: "unit" as "cum", waste: 0, defaults: {}, names: {}, mats: () => [] },
    waterproof: { label: "Waterproofing coat", base: "sqm", waste: 10, defaults: { kg: 2 }, names: { kg: "kg/sqm (all coats)" }, mats: (p) => [m("Waterproof coating", "kg", p.kg)] },
};

export const params = (b: Build): P => ({ ...RECIPES[b.recipe].defaults, ...b.p });

/** Recalculate materials after a size or mix value changes, keeping chosen rates. */
export function setParam(b: Build, key: string, value: number): Build {
    const p = { ...params(b), [key]: value };
    // Keep chosen rates, materials the user added, and materials the user removed.
    const fresh = RECIPES[b.recipe].mats(p).filter((x) => !b.off?.includes(x.name)).map((x) => {
        const old = b.mats.find((y) => !y.own && (y.name === x.name || y.name.startsWith("Steel")));
        return { ...x, rate: old?.rate || 0, from: old?.from };
    });
    return { ...b, p, mats: [...fresh, ...b.mats.filter((y) => y.own)] };
}

/** Why a working cannot be used yet, or null. */
export function problem(b: Build): string | null {
    const p = params(b);
    if (Object.entries(p).some(([k, v]) => !(v > 0) && !["j", "putty", "unitWaste", "mortarWaste", "adhesiveWaste", "admix"].includes(k))) return "Fill in all the size and mix values.";
    return b.recipe === "rcc20" && !b.ref?.trim() ? "Enter the approved mix reference." : null;
}

/** How many recipe base units are in one line unit, or null if the recipe cannot be used with that unit. */
export function factor(recipe: string, unit: string, p?: P): number | null {
    if (recipe === "custom") return 1;
    const base: string | undefined = RECIPES[recipe]?.base;
    if (base === unit) return 1;
    if (base === "sqm" && unit === "sqft") return 0.09290304;
    if (base === "cum" && unit === "cft") return 0.028316846592;
    // Masonry entered by volume: area = volume / wall thickness.
    const w = (p?.w || RECIPES[recipe]?.defaults.w) / 1000;
    if ((recipe === "brick" || recipe === "aac") && (unit === "cum" || unit === "cft")) return (unit === "cum" ? 1 : 0.028316846592) / w;
    return null;
}

export function newBuild(recipe: string, preset: P = {}): Build {
    const r = RECIPES[recipe], p = { ...r.defaults, ...preset };
    return { recipe, p, mats: r.mats(p), labour: 0, wastePct: r.waste };
}

/** Rate per line unit (material with wastage plus labour). null until every material has a rate. */
export function unitRate(b: Build, unit: string): number | null {
    const f = factor(b.recipe, unit, b.p);
    if (f === null || problem(b) || (!b.mats.length && !b.labour) || b.mats.some((x) => x.per > 0 && !(x.rate > 0))) return null;
    const material = b.mats.reduce((sum, x) => sum + x.per * x.rate, 0) * (1 + b.wastePct / 100);
    return +(material * f + b.labour).toFixed(2);
}

export const totalQty = (l: Line, x: Mat) =>
    l.build && !problem(l.build) ? quantity(l) * (factor(l.build.recipe, l.unit, l.build.p) || 0) * x.per * (1 + l.build.wastePct / 100) : 0;

/** Materials added up across all lines, by name and unit. */
export function materialList(lines: Line[]) {
    const totals = new Map<string, { name: string; unit: string; qty: number }>();
    lines.forEach((l) => l.build?.mats.forEach((x) => {
        const key = `${x.name}|${x.unit}`;
        const row = totals.get(key) || { name: x.name, unit: x.unit, qty: 0 };
        row.qty += totalQty(l, x);
        totals.set(key, row);
    }));
    // Round bags and pieces only now, after all lines are added together.
    return Array.from(totals.values()).filter((r) => r.qty > 0)
        .map((r) => ({ ...r, net: r.qty, qty: r.unit === "bag" || r.unit === "nos" ? Math.ceil(r.qty - 1e-9) : r.qty }));
}

/** A price in the material list's unit converted to the breakdown's unit, or null if unsafe. */
export function priceIn(rate: number, from: string, to: MatUnit): number | null {
    const u = from.trim().toLowerCase().replace(/[. ]/g, "");
    const same: Record<MatUnit, string[]> = { bag: ["bag", "bags"], cum: ["cum", "m3"], kg: ["kg", "kgs"], nos: ["nos", "no", "each", "pcs"], sqm: ["sqm", "sqmt"], ltr: ["ltr", "ltrs", "litre", "liter", "l"] };
    if (!rate) return null;
    if (same[to].includes(u)) return rate;
    if (to === "sqm" && ["sqft", "sft"].includes(u)) return +(rate * 10.7639104).toFixed(2);
    if (to === "cum" && u === "cft") return +(rate * 35.3146667).toFixed(2);
    if (to === "bag" && ["kg", "kgs"].includes(u)) return rate * 50;
    return null;
}

/** Calculation review: the steps behind one line. */
export function steps(l: Line): string[] {
    if (!l.build) return [`Quantity ${quantity(l).toFixed(3)} ${l.unit} × rate`];
    const issue = problem(l.build);
    if (issue) return [issue];
    return [`Measured quantity = ${quantity(l).toFixed(3)} ${l.unit}`,
    ...l.build.mats.map((x) => `${x.name}: ${totalQty(l, x).toFixed(3)} ${x.unit} (incl. ${l.build!.wastePct}% waste)`)];
}