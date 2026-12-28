// KIT-01 kitchen base shutter cabinet. Pure calculations from the CTI furniture BOM spec (Rev 1.0).
// Dimensions are nominal panel sizes in mm. Nothing is rounded until it is displayed.

export const SQMM_PER_SQFT = 92903.04;
export const SHEET = { length: 2440, width: 1220 };

export interface Inputs {
    W: number; H: number; D: number;          // carcass size; D includes the back
    T: number; B: number; Ts: number;         // carcass, back and shutter thickness
    P: number; S: number; N: number;          // partitions, shelves per bay, shutters
    G: number; C: number; F: number;          // door gap, shelf front and side clearance
    quantity: number;
    hingesPerDoor: number; handles: boolean; legs: number;
    leftExposed: boolean; rightExposed: boolean;
    hiddenSidesInner: boolean;                // false = every side gets a decorative face (spec example)
    wastePct: number;                         // sheets, edges and adhesive only
    faceGlueKgPerSqft: number; edgeGlueKgPerM: number;
    labourPerSqft: number; otherDirect: number; overheadPct: number;
    priceMode: "markup" | "margin"; pricePct: number;
    discountPct: number; taxPct: number;
}

export const DEFAULTS: Inputs = {
    W: 900, H: 720, D: 600, T: 18, B: 12, Ts: 18,
    P: 0, S: 1, N: 2, G: 2, C: 5, F: 0,
    quantity: 1, hingesPerDoor: 2, handles: true, legs: 4,
    leftExposed: false, rightExposed: false, hiddenSidesInner: false,
    wastePct: 10, faceGlueKgPerSqft: 0.035, edgeGlueKgPerM: 0,
    labourPerSqft: 250, otherDirect: 0, overheadPct: 10,
    priceMode: "markup", pricePct: 20, discountPct: 0, taxPct: 0,
};

export type RateKey = "carcass" | "back" | "shutter" | "decorative" | "inner" | "edge"
    | "hinge" | "handle" | "pin" | "leg" | "glue" | "fastener";

export interface Panel { part: string; length: number; width: number; thickness: number; qty: number; sqft: number; }
export interface BomLine { key: RateKey; label: string; uom: string; net: number; est: number; }

export function validate(i: Inputs): string[] {
    const errors: string[] = [];
    const positive: [keyof Inputs, string][] = [["W", "Width"], ["H", "Height"], ["D", "Depth"], ["T", "Carcass thickness"],
    ["B", "Back thickness"], ["Ts", "Shutter thickness"], ["quantity", "Quantity"]];
    for (const [k, label] of positive) if (!((i[k] as number) > 0)) errors.push(`${label} must be more than zero.`);
    for (const [k, v] of Object.entries(i)) {
        if (typeof v === "number" && (!Number.isFinite(v) || v < 0)) errors.push(`${k} cannot be negative or blank.`);
    }
    const counts: (keyof Inputs)[] = ["P", "S", "N", "quantity", "hingesPerDoor", "legs"];
    for (const k of counts) if (!Number.isInteger(i[k])) errors.push(`${k} must be a whole number.`);
    if (i.priceMode === "margin" && i.pricePct >= 100) errors.push("Margin must be below 100%.");
    if (i.discountPct > 100) errors.push("Discount cannot exceed 100%.");
    if (errors.length) return errors;

    const J = (i.W - (i.P + 2) * i.T) / (i.P + 1);
    if (i.W - 2 * i.T <= 0 || i.H - 2 * i.T <= 0) errors.push("The cabinet is too small for this thickness.");
    if (i.D - i.B - i.C <= 0) errors.push("Depth is too small for the back and shelf clearance.");
    if (J - 2 * i.F <= 0) errors.push("Too many partitions for this width.");
    if (i.N > 0 && ((i.W - (i.N + 1) * i.G) / i.N <= 0 || i.H - 2 * i.G <= 0)) errors.push("Doors and gaps do not fit the opening.");
    return errors;
}

export function calculate(i: Inputs, rates: Record<RateKey, number>) {
    const I = i.W - 2 * i.T;
    const K = i.D - i.B;
    const J = (i.W - (i.P + 2) * i.T) / (i.P + 1);
    const doorW = i.N > 0 ? (i.W - (i.N + 1) * i.G) / i.N : 0;
    const doorH = i.H - 2 * i.G;
    const shelves = i.S * (i.P + 1);

    const panel = (part: string, length: number, width: number, thickness: number, qty: number): Panel =>
        ({ part, length, width, thickness, qty: qty * i.quantity, sqft: (length * width * qty * i.quantity) / SQMM_PER_SQFT });
    const sides = panel("Sides", i.H, K, i.T, 2);
    const horizontals = panel("Top and bottom", I, K, i.T, 2);
    const partitions = panel("Partitions", i.H - 2 * i.T, K, i.T, i.P);
    const shelf = panel("Shelves", J - 2 * i.F, K - i.C, i.T, shelves);
    const back = panel("Back", i.H, i.W, i.B, 1);
    const doors = panel("Doors", doorH, doorW, i.Ts, i.N);
    const panels = [sides, horizontals, partitions, shelf, back, doors].filter((p) => p.qty > 0);

    // Faces: a hidden side can take inner laminate on both faces.
    const hiddenSides = i.hiddenSidesInner ? Number(!i.leftExposed) + Number(!i.rightExposed) : 0;
    const oneSide = sides.sqft / 2;
    const decorative = (2 - hiddenSides) * oneSide + horizontals.sqft + doors.sqft;
    const inner = sides.sqft + hiddenSides * oneSide + horizontals.sqft
        + 2 * (partitions.sqft + shelf.sqft) + back.sqft + doors.sqft;

    // Edges: front edge of carcass parts and shelves, all four edges of doors.
    const edge = i.quantity * (2 * i.H + 2 * I + i.P * (i.H - 2 * i.T) + shelves * (J - 2 * i.F)
        + i.N * 2 * (doorH + doorW)) / 1000;
    const glue = (decorative + inner) * i.faceGlueKgPerSqft + edge * i.edgeGlueKgPerM;

    const waste = 1 + i.wastePct / 100;
    const sheet = (key: RateKey, label: string, uom: string, net: number): BomLine => ({ key, label, uom, net, est: net * waste });
    const count = (key: RateKey, label: string, uom: string, per: number): BomLine =>
        ({ key, label, uom, net: per * i.quantity, est: per * i.quantity });

    const bom = [
        sheet("carcass", `${i.T} mm plywood (carcass)`, "sqft", sides.sqft + horizontals.sqft + partitions.sqft + shelf.sqft),
        sheet("shutter", `${i.Ts} mm plywood (shutters)`, "sqft", doors.sqft),
        sheet("back", `${i.B} mm plywood (back)`, "sqft", back.sqft),
        sheet("decorative", "Decorative laminate", "sqft", decorative),
        sheet("inner", "Inner laminate", "sqft", inner),
        sheet("edge", "Edge banding", "m", edge),
        count("hinge", "Hinges", "Nos", i.N * i.hingesPerDoor),
        count("handle", "Handles", "Nos", i.handles ? i.N : 0),
        count("pin", "Shelf pins", "Nos", shelves * 4),
        count("leg", "Legs", "Nos", i.legs),
        sheet("glue", "Adhesive", "kg", glue),
        count("fastener", "Fastener allowance", "lot", 1),
    ].filter((l) => l.net > 0);

    const lines = bom.map((l) => ({ ...l, rate: rates[l.key] || 0, amount: l.est * (rates[l.key] || 0) }));
    const material = lines.reduce((sum, l) => sum + l.amount, 0);
    const elevation = (i.W * i.H * i.quantity) / SQMM_PER_SQFT;
    const labour = elevation * i.labourPerSqft;
    const direct = material + labour + i.otherDirect;
    const overhead = direct * (i.overheadPct / 100);
    const cost = direct + overhead;
    const selling = i.priceMode === "markup" ? cost * (1 + i.pricePct / 100) : cost / (1 - i.pricePct / 100);
    const discount = selling * (i.discountPct / 100);
    const tax = (selling - discount) * (i.taxPct / 100);
    const total = selling - discount + tax;

    const warnings = panels
        .filter((p) => Math.max(p.length, p.width) > SHEET.length || Math.min(p.length, p.width) > SHEET.width)
        .map((p) => `${p.part}: ${Math.round(p.length)} x ${Math.round(p.width)} mm does not fit a ${SHEET.length} x ${SHEET.width} sheet.`);

    return {
        panels, lines, warnings, elevation,
        costs: {
            material, labour, other: i.otherDirect, direct, overhead, cost, selling, discount, tax, total,
            rate: selling / elevation
        },
    };
}

/** Lists only what is actually included, so nothing uncosted is promised. */
export function describe(i: Inputs, grade: string, names: Partial<Record<RateKey, string>>): string {
    const named = (key: RateKey, text: string) => (names[key] ? `${text} (${names[key]})` : text);
    const hardware = [
        i.N * i.hingesPerDoor > 0 && "hinges", i.handles && i.N > 0 && "handles",
        i.S > 0 && "shelf supports", i.legs > 0 && "legs", "fixing accessories",
    ].filter(Boolean).join(", ");
    return `Supply, fabrication and installation of modular kitchen base storage unit of carcass dimensions `
        + `${i.W} mm (W) x ${i.H} mm (H) x ${i.D} mm (D), using ${named("carcass", `${i.T} mm ${grade} plywood`)} for carcass`
        + `${i.S > 0 ? " and shelves" : ""}`
        + `${i.N > 0 ? `, ${named("shutter", `${i.Ts} mm ${grade} plywood`)} for ${i.N} shutter(s)` : ", without shutters"}`
        + ` and ${named("back", `${i.B} mm ${grade} plywood`)} for the back panel. `
        + `Finish specified external faces with ${named("decorative", "decorative laminate")} and internal faces with `
        + `${named("inner", "inner laminate")}, bonded with adhesive. Provide ${named("edge", "edge banding")} to specified edges, `
        + `${hardware}, complete as per approved drawings. Countertop, sink, plumbing and plinth measured separately. `
        + `Quantity: ${i.quantity}. UOM: sqft of front elevation.`;
}