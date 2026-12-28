// General construction BOQ: measurement based (nos x length x width x height) with quantity x rate.

export const SECTIONS = ["Civil / Earthwork", "Concrete", "Masonry", "Plastering", "Flooring & Tiling", "Painting",
    "False Ceiling", "Doors & Windows", "Carpentry & Furniture", "Electrical", "Plumbing", "Other"];

export type Unit = "sqft" | "sqm" | "cft" | "cum" | "rft" | "rmt" | "nos" | "kg" | "lot";
export const UNITS: Unit[] = ["sqft", "sqm", "cft", "cum", "rft", "rmt", "nos", "kg", "lot"];

export interface Line {
    build?: import("./recipes").Build;
    id: string; section: string; description: string; unit: Unit;
    nos: number; length: number; breadth: number; height: number;   // feet for sqft/cft/rft, metres for sqm/cum/rmt
    rate: number;
    location?: string;
    allIn: boolean;                                                  // rate already includes overhead and profit
}

export interface Charges { overheadPct: number; contingencyPct?: number; profitPct: number; marginMode?: boolean; gstPct: number; }

export const dimensionsFor = (unit: Unit) =>
    unit === "cft" || unit === "cum" ? 3 : unit === "sqft" || unit === "sqm" ? 2 : unit === "rft" || unit === "rmt" ? 1 : 0;

/** A negative nos is a deduction, for example a door opening in a wall. */
export function quantity(l: Line): number {
    if (l.build?.recipe === "steel") return l.nos * l.length * (Math.PI / 4) * ((l.build.p?.dia || 12) / 1000) ** 2 * 7850;
    const d = dimensionsFor(l.unit);
    if (d === 0) return l.nos;
    if (d === 1) return l.nos * l.length;
    // Area uses breadth (floors) or height (walls), whichever is filled in.
    if (d === 2) return l.nos * l.length * (l.breadth || l.height);
    return l.nos * l.length * l.breadth * l.height;
}

export const amount = (l: Line) => quantity(l) * l.rate;

export function summarise(lines: Line[], c: Charges) {
    const sections = new Map<string, number>();
    for (const l of lines) sections.set(l.section, (sections.get(l.section) || 0) + amount(l));
    const subtotal = lines.reduce((s, l) => s + amount(l), 0);
    const chargeable = lines.filter((l) => !l.allIn).reduce((s, l) => s + amount(l), 0);
    const overhead = chargeable * (c.overheadPct / 100);
    const contingency = chargeable * ((c.contingencyPct || 0) / 100);
    const cost = chargeable + overhead + contingency;
    const pct = c.profitPct / 100; // margin is a share of selling price, markup a share of cost
    const profit = c.marginMode ? (pct < 1 ? cost / (1 - pct) - cost : 0) : cost * pct;
    const beforeTax = subtotal + overhead + contingency + profit;
    const gst = beforeTax * (c.gstPct / 100);
    return { sections: Array.from(sections), subtotal, overhead, contingency, profit, beforeTax, gst, total: beforeTax + gst };
}