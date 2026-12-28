import type { RateKey } from "./engine";

/** Illustrative rates from the spec example. They are NOT market rates. */
export const EXAMPLE_RATES: Record<RateKey, number> = {
    carcass: 120, shutter: 120, back: 80, decorative: 65, inner: 35, edge: 15,
    hinge: 180, handle: 150, pin: 8, leg: 90, glue: 200, fastener: 10,
};

const UNITS: Record<string, string[]> = {
    sqft: ["sqft", "sft", "sq ft", "sq.ft"],
    m: ["m", "mtr", "rmt", "meter", "metre"],
    Nos: ["nos", "no", "no.", "each", "pcs"],
    kg: ["kg", "kgs"],
    lot: ["lot", "ls"],
};

/** A material's rate expressed in the unit a BOM line needs, or null if it cannot be converted safely. */
export function rateInUom(rate: number, unit: string, uom: string): number | null {
    const u = unit.trim().toLowerCase();
    if (UNITS[uom]?.includes(u)) return rate;
    if (uom === "sqft" && ["sqm", "sqmt", "sq m", "sq.m"].includes(u)) return Math.round((rate / 10.7639104) * 10000) / 10000;
    return null;
}