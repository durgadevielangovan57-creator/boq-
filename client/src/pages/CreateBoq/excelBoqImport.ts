// Excel → BOM import parser.
//
// Pure functions only: nothing here talks to the server or touches existing BOM
// code. It reads a priced-BOQ workbook (several sheets, section letters, numbered
// items, Supply / Labour rate columns) and returns flat rows ready to preview.
//
// Layout rules (see ExcelImportDialog for the UI):
//   * A, B, C… (capital letter, no qty/rate)     -> category
//   * numbered / lettered row with no qty & rate  -> product heading
//   * priced row                                  -> ONE BOM row (qty x (supply+labour))
//   * priced row with no serial no.               -> extra line of the product above
//   * row with only text under a priced row       -> part of that row's description
//   * TOTAL / GRAND TOTAL rows                    -> never imported, used for checking

import * as XLSX from "xlsx";

export type ImportRow = {
    key: string;            // unique within the file
    importKey: string;      // stable key used to detect "already imported"
    sheet: string;
    excelRow: number;       // 1-based row in the sheet
    sl: string;
    category: string;
    product: string;        // heading the line belongs to ("" if standalone)
    title: string;
    description: string;
    unit: string;
    qty: number;
    supplyRate: number;
    labourRate: number;
    issues: string[];
    include: boolean;
    /** true when the item name came from a separate Product / Item column */
    nameFromColumn?: boolean;
};

export type SheetCheck = {
    sheet: string;
    excelSupply: number | null;   // from the sheet's GRAND TOTAL row, if found
    excelLabour: number | null;
};

export type SheetMode = "standard" | "flexible" | "manual";

export type ParsedWorkbook = {
    fileName: string;
    rows: ImportRow[];
    checks: SheetCheck[];
    skippedSheets: { sheet: string; reason: string }[];
    /** how each read sheet was understood (optional, for the column-mapping UI) */
    info?: Record<string, { mode: SheetMode; hasLabour: boolean; rateIncludesLabour?: boolean; autoIncludesLabour?: boolean }>;
};

const s = (v: any) => (v === null || v === undefined ? "" : String(v).replace(/ /g, " ").trim());
const lc = (v: any) => s(v).toLowerCase();

function num(v: any): number | null {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return isFinite(v) ? v : null;
    const t = String(v).replace(/[₹,\s]/g, "");
    if (t === "" || !/^-?\d*\.?\d+$/.test(t)) return null;
    return parseFloat(t);
}

const isBlank = (v: any) => s(v) === "";

type Layout = {
    headerRow: number;
    slCol: number;
    descCol: number;
    qtyCol: number;
    unitCol: number;
    supCol: number;
    labCol: number;
    supAmtCol: number;
    labAmtCol: number;
    firstDataRow: number;
    /** simple sheet: one Rate column (no Supply / Labour split), headings may carry a qty */
    singleRate?: boolean;
    /** optional "Product" / "Item" name column (separate from Description); -1 / undefined if none */
    productCol?: number;
    /** true for layouts found by the flexible detector or a manual column mapping */
    flex?: boolean;
};

function findLayout(grid: any[][]): Layout | null {
    const limit = Math.min(grid.length, 25);
    for (let i = 0; i < limit; i++) {
        const row = grid[i] || [];
        const descCol = row.findIndex((c) => /^description/.test(lc(c)));
        const productCol = row.findIndex((c, idx) => idx !== descCol && /^(product|item)(\s*name)?$/.test(lc(c)));
        const slCol = row.findIndex((c) => /^s(l|r)\.?\s*no/.test(lc(c)));
        if (descCol < 0 || slCol < 0) continue;

        // quantity: prefer "Total Qty", else "Qty"
        let qtyCol = row.findIndex((c) => /total\s*qty/.test(lc(c)));
        if (qtyCol < 0) qtyCol = row.findIndex((c) => /^qty|^quantity/.test(lc(c)));
        const unitCol = row.findIndex((c) => /^unit$/.test(lc(c)));
        if (qtyCol < 0 || unitCol < 0) continue; // summary sheets have neither

        // The Supply / Labour pair sits on the same or the next row.
        let sup: number[] = [];
        let lab: number[] = [];
        let subRow = i;
        for (const r of [i, i + 1]) {
            const cells = grid[r] || [];
            const sp: number[] = [];
            const lb: number[] = [];
            cells.forEach((c, idx) => {
                const t = lc(c);
                if (/^supply/.test(t)) sp.push(idx);
                if (/^labou?r/.test(t)) lb.push(idx);
            });
            if (sp.length && lb.length) { sup = sp; lab = lb; subRow = r; break; }
        }
        if (!sup.length || !lab.length) {
            // Simple sheets: a single "Rate" column and no Supply / Labour split.
            const rateCol = row.findIndex((c) => /^(unit\s*)?rate/.test(lc(c)));
            if (rateCol < 0) continue;
            const amtCol = row.findIndex((c, idx) => idx > rateCol && /^(amount|total)/.test(lc(c)));
            return {
                headerRow: i, slCol, descCol, qtyCol, unitCol,
                supCol: rateCol, labCol: -1, supAmtCol: amtCol, labAmtCol: -1,
                firstDataRow: i + 1, singleRate: true, productCol,
            };
        }

        return {
            headerRow: i,
            slCol,
            descCol,
            qtyCol,
            unitCol,
            supCol: sup[0],
            labCol: lab[0],
            supAmtCol: sup[1] ?? -1,
            labAmtCol: lab[1] ?? -1,
            firstDataRow: subRow + 1,
            productCol,
        };
    }
    return null;
}

/**
 * Sheets with NO header row, laid out as:
 *   A: Sl no | B: Description | C: Qty | D: Unit | E: Rate | F: Amount
 * Used only when no header row was found. Needs at least 2 rows that look like this.
 */
function findHeaderlessLayout(grid: any[][]): Layout | null {
    let hits = 0;
    for (const row of grid) {
        if (!row) continue;
        if (s(row[1]) && num(row[2]) !== null && num(row[4]) !== null && s(row[3]) && num(row[3]) === null) hits++;
    }
    if (hits < 2) return null;
    return {
        headerRow: -1, slCol: 0, descCol: 1, qtyCol: 2, unitCol: 3,
        supCol: 4, labCol: -1, supAmtCol: -1, labAmtCol: -1,
        firstDataRow: 0, singleRate: true,
    };
}

function firstLine(text: string, max = 140): string {
    const line = text.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || "";
    return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

type ParseOpts = {
    /** text-only rows with no serial no. are section headings (not part of the previous description) */
    textSections?: boolean;
    /** the Supply rate already contains the Labour / Erection rate -> supply = supply - labour */
    rateIncludesLabour?: boolean;
};

function parseSheet(name: string, grid: any[][], layout: Layout, rows: ImportRow[], checks: SheetCheck[], opts: ParseOpts = {}) {
    let category = "";
    let heading = "";           // current product heading
    let headingText = "";       // its full text (for description of children)
    let last: ImportRow | null = null;
    const check: SheetCheck = { sheet: name, excelSupply: null, excelLabour: null };
    let grandSeen = false;

    for (let r = layout.firstDataRow; r < grid.length; r++) {
        const row = grid[r] || [];
        if (row.every(isBlank)) continue;

        const sl = s(row[layout.slCol]);
        const desc = s(row[layout.descCol]);
        const nameCell = layout.productCol !== undefined && layout.productCol >= 0 ? s(row[layout.productCol]) : "";
        const qtyRaw = row[layout.qtyCol];
        const supRaw = row[layout.supCol];
        const labRaw = row[layout.labCol];
        const hasQty = !isBlank(qtyRaw);
        const hasRate = !isBlank(supRaw) || !isBlank(labRaw);

        // totals: never imported, used only to cross-check. Prefer a pre-GST
        // GRAND TOTAL, else the sum of the SUB TOTALs (GST-inclusive totals are ignored).
        if (/^(grand\s*total|sub\s*total|total)\b/i.test(desc) && !hasQty && !hasRate) {
            if (layout.supAmtCol >= 0 && !/gst/i.test(desc)) {
                const sup = num(row[layout.supAmtCol]);
                const lab = layout.labAmtCol >= 0 ? num(row[layout.labAmtCol]) : null;
                if (/^grand\s*total/i.test(desc)) { if (sup !== null) { check.excelSupply = sup; check.excelLabour = lab; grandSeen = true; } }
                else if (/^sub\s*total/i.test(desc) && !grandSeen) {
                    check.excelSupply = (check.excelSupply ?? 0) + (sup ?? 0);
                    check.excelLabour = (check.excelLabour ?? 0) + (lab ?? 0);
                }
                else if (layout.flex && /^total/i.test(desc) && !grandSeen && sup !== null) { check.excelSupply = sup; check.excelLabour = lab; }
            }
            last = null;
            continue;
        }
        if (!desc && !hasQty && !hasRate) continue;

        // category: single capital letter, nothing priced
        if (/^[A-Z]$/.test(sl) && !hasQty && !hasRate) {
            category = firstLine(desc, 120);
            heading = "";
            headingText = "";
            last = null;
            continue;
        }

        // product heading: has a serial no. but nothing priced
        if (sl && !hasRate && (!hasQty || (layout.singleRate && !layout.flex))) {
            heading = firstLine(desc, 120);
            headingText = desc;
            last = null;
            continue;
        }

        // (flexible layouts) a text-only row with no serial no. is a section heading
        if (opts.textSections && !sl && !hasQty && !hasRate && (!last || desc === desc.toUpperCase())) {
            category = firstLine(desc, 120);
            heading = "";
            headingText = "";
            last = null;
            continue;
        }

        // description-only line under a priced row -> part of its description
        if (!sl && !hasQty && !hasRate) {
            if (last) last.description = `${last.description}\n${desc}`.trim();
            continue;
        }

        // priced line
        const isTopLevelInt = layout.singleRate ? /^(\d+|[A-Za-z])$/.test(sl) : /^\d+$/.test(sl);
        if (isTopLevelInt) { heading = ""; headingText = ""; }
        const issues: string[] = [];

        let qty = 0;
        if (hasQty) {
            const q = num(qtyRaw);
            if (q === null) { issues.push(`Quantity "${s(qtyRaw)}" is not a number`); }
            else qty = q;
        }
        let supplyRate = num(supRaw) ?? 0;
        const labourRate = num(labRaw) ?? 0;
        if (opts.rateIncludesLabour && labourRate > 0) supplyRate = Math.max(0, supplyRate - labourRate);
        if (supplyRate === 0 && labourRate === 0) issues.push("No rate");
        if (qty === 0 && !issues.some((x) => x.startsWith("Quantity"))) issues.push("Zero quantity");

        let product = heading;
        if (!sl && last) product = last.product || last.title; // "And its terminations" style lines
        const description = desc;

        const importKey = `${name}|${r + 1}|${firstLine(desc, 60)}|${qty}|${supplyRate}|${labourRate}`;
        const item: ImportRow = {
            key: `${name}#${r + 1}`,
            importKey,
            sheet: name,
            excelRow: r + 1,
            sl,
            category,
            product,
            title: nameCell ? firstLine(nameCell) : firstLine(desc),
            nameFromColumn: !!nameCell,
            description,
            unit: s(row[layout.unitCol]) || "Nos",
            qty,
            supplyRate,
            labourRate,
            issues,
            // Lines with no quantity, no rate or a bad quantity are listed but NOT ticked.
            include: issues.length === 0,
        };
        rows.push(item);
        last = item;
    }
    checks.push(check);
}

// ── Flexible detection (only used when the standard detector finds nothing) ──────

const norm = (v: any) => lc(v).replace(/[\s.]/g, ""); // "S.NO." -> "sno"
const SL_WORDS = new Set(["sno", "slno", "srno", "sl", "sr", "no", "itemno", "item#", "#", "ref", "refno", "serialno", "sn", "slno#"]);
const UNIT_WORDS = new Set(["unit", "units", "uom", "unitofmeasure", "um"]);
const hSl = (t: any) => SL_WORDS.has(norm(t));
const hDesc = (t: any) => norm(t).length <= 40 && /^(description|particular|details?$|scopeofwork|workdescription|nameofwork|itemdescription)/.test(norm(t));
const hItem = (t: any) => /^(product|item|material)(name)?$/.test(norm(t));
const hQty = (t: any) => norm(t).length <= 20 && /^(total)?(qty|quantity|qnty)/.test(norm(t));
const hUnit = (t: any) => UNIT_WORDS.has(norm(t));
const hSupply = (t: any) => norm(t).length <= 22 && /^(supply|materialrate)/.test(norm(t));
const hLabour = (t: any) => norm(t).length <= 22 && /^(labou?r|erection|installation|install|fixing|erect|inst)/.test(norm(t));
const hRate = (t: any) => norm(t).length <= 16 && /^(unit)?(rate|price)/.test(norm(t));
const hAmount = (t: any) => /amount|total/.test(lc(t));

function findFlexibleLayout(grid: any[][]): Layout | null {
    const limit = Math.min(grid.length, 40);
    for (let i = 0; i < limit; i++) {
        const row = grid[i] || [];
        const next = grid[i + 1] || [];
        const width = Math.max(row.length, next.length);
        let sl = -1, desc = -1, item = -1, qty = -1, unit = -1;
        const sup: number[] = [], lab: number[] = [], rate: number[] = [];
        let usedNext = false;
        for (let c = 0; c < width; c++) {
            const a = row[c];
            const b = next[c];
            if (sl < 0 && hSl(a)) sl = c;
            if (desc < 0 && hDesc(a)) desc = c;
            else if (item < 0 && hItem(a)) item = c;
            if (qty < 0 && hQty(a)) qty = c;
            if (unit < 0 && hUnit(a)) unit = c;
            // supply / labour / rate headings may sit on this row or the sub-heading row below
            if (hSupply(a)) sup.push(c); else if (hSupply(b)) { sup.push(c); usedNext = true; }
            if (hLabour(a)) lab.push(c); else if (hLabour(b)) { lab.push(c); usedNext = true; }
            if (hRate(a) || hRate(b)) rate.push(c);
        }
        if (desc < 0 || qty < 0) continue;
        if (!sup.length && !lab.length && !rate.length) continue;

        const amtOf = (cands: number[]) => {
            const a = cands.find((c, idx) => idx > 0 && (hAmount(row[c]) || hAmount(next[c])));
            return a ?? (cands.length > 1 ? cands[1] : -1);
        };
        let supCol = sup.length ? sup[0] : (rate.length ? rate[0] : -1);
        let labCol = lab.length ? lab[0] : -1;
        if (supCol < 0 && labCol >= 0) { supCol = labCol; labCol = -1; }
        if (supCol < 0) continue;
        return {
            headerRow: i,
            slCol: sl,
            descCol: desc,
            qtyCol: qty,
            unitCol: unit,
            supCol,
            labCol,
            supAmtCol: sup.length ? amtOf(sup) : (rate.length ? row.findIndex((c, idx) => idx > rate[0] && /^(amount|total)/.test(lc(c))) : -1),
            labAmtCol: lab.length ? amtOf(lab) : -1,
            firstDataRow: usedNext ? i + 2 : i + 1,
            singleRate: labCol < 0,
            productCol: item >= 0 ? item : undefined,
            flex: true,
        };
    }
    return null;
}

// ── Manual column mapping (columns are 0-based, -1 = none) ───────────────────────

export type SheetMapping = {
    /** 1-based number of the LAST heading row; item rows start on the next row (0 = no heading row) */
    headerRow: number;
    sl: number;
    desc: number;
    item: number;
    unit: number;
    qty: number;
    supply: number;
    labour: number;
};

export type SheetOptions = {
    mapping?: SheetMapping;
    rateIncludesLabour?: boolean;
    textSections?: boolean;
};

export type SheetGrid = {
    name: string;
    grid: any[][];
    /** cell formulas, keyed "row:col" in grid coordinates (only cells that hold a formula) */
    formulas?: Record<string, string>;
    /** where the grid starts on the real sheet (0-based), for turning grid positions into cell references */
    origin?: { r: number; c: number };
};

function layoutFromMapping(m: SheetMapping): Layout {
    return {
        headerRow: Math.max(0, m.headerRow - 1),
        slCol: m.sl,
        descCol: m.desc,
        qtyCol: m.qty,
        unitCol: m.unit,
        supCol: m.supply,
        labCol: m.labour,
        supAmtCol: -1,
        labAmtCol: -1,
        firstDataRow: Math.max(0, m.headerRow),
        singleRate: m.labour < 0,
        productCol: m.item >= 0 ? m.item : undefined,
        flex: true,
    };
}

function detectLayout(grid: any[][]): { layout: Layout; mode: SheetMode } | null {
    const std = findLayout(grid);
    if (std) return { layout: std, mode: "standard" };
    const flex = findFlexibleLayout(grid);          // real heading row with other wording (S.NO, Particulars, UOM ...)
    if (flex) return { layout: flex, mode: "flexible" };
    const headerless = findHeaderlessLayout(grid);  // no heading row at all
    return headerless ? { layout: headerless, mode: "standard" } : null;
}

/** Best guess of the column mapping for a sheet (used to pre-fill the mapping form). */
export function suggestMapping(grid: any[][]): SheetMapping | null {
    const d = detectLayout(grid);
    if (!d) return null;
    const l = d.layout;
    return {
        headerRow: l.firstDataRow,
        sl: l.slCol, desc: l.descCol, item: l.productCol ?? -1, unit: l.unitCol,
        qty: l.qtyCol, supply: l.supCol, labour: l.labCol,
    };
}

/** Column choices for the mapping form: letter + the heading text found near the heading row. */
export function describeColumns(grid: any[][], headerRow: number, maxCols = 20): { index: number; label: string }[] {
    const width = Math.min(maxCols, Math.max(0, ...grid.slice(0, 60).map((r) => (r || []).length)));
    const rowsToRead = headerRow > 0 ? [headerRow - 2, headerRow - 1] : [0, 1];
    const out: { index: number; label: string }[] = [];
    for (let c = 0; c < width; c++) {
        const txt = rowsToRead
            .map((r) => (r >= 0 ? s((grid[r] || [])[c]) : ""))
            .filter(Boolean)
            .join(" / ");
        out.push({ index: c, label: `${XLSX.utils.encode_col(c)}${txt ? ` — ${txt.length > 26 ? txt.slice(0, 25) + "…" : txt}` : ""}` });
    }
    return out;
}

export async function readWorkbookGrids(file: File): Promise<SheetGrid[]> {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array", cellDates: false });
    return wb.SheetNames.map((name) => {
        const ws = wb.Sheets[name];
        const ref = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
        const formulas: Record<string, string> = {};
        for (const addr of Object.keys(ws)) {
            if (addr[0] === "!") continue;
            const f = (ws as any)[addr]?.f;
            if (!f) continue;
            const cell = XLSX.utils.decode_cell(addr);
            formulas[`${cell.r - ref.s.r}:${cell.c - ref.s.c}`] = String(f);
        }
        return {
            name,
            grid: XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, raw: true, defval: null, blankrows: true }),
            formulas,
            origin: { r: ref.s.r, c: ref.s.c },
        };
    });
}

/**
 * True when the Supply cells are formulas that point at the Labour / Erection cell of the SAME row
 * (e.g. Supply "=250+F5" with Labour in F5): the supply rate already contains the labour rate, so
 * adding the two would count labour twice. Needs at least 2 such rows and most formula rows to agree.
 */
function supplyFormulaIncludesLabour(sheet: SheetGrid, layout: Layout): boolean {
    if (!sheet.formulas || layout.labCol < 0 || layout.supCol < 0) return false;
    const o = sheet.origin || { r: 0, c: 0 };
    const labLetter = XLSX.utils.encode_col(layout.labCol + o.c);
    let withFormula = 0;
    let pointing = 0;
    for (let r = layout.firstDataRow; r < sheet.grid.length; r++) {
        const f = sheet.formulas[`${r}:${layout.supCol}`];
        if (!f) continue;
        withFormula++;
        const re = new RegExp(`(^|[^A-Za-z$!'])\\$?${labLetter}\\$?${r + o.r + 1}(?!\\d)`);
        if (re.test(f)) pointing++;
    }
    return pointing >= 2 && pointing / withFormula >= 0.5;
}

/**
 * Turn the sheets' cell grids into import rows.
 * Order for each sheet: manual mapping (if given) -> standard detector -> headerless -> flexible detector.
 * Files the standard detector already reads are parsed exactly as before.
 */
export function parseGrids(fileName: string, sheets: SheetGrid[], options: Record<string, SheetOptions> = {}): ParsedWorkbook {
    const rows: ImportRow[] = [];
    const checks: SheetCheck[] = [];
    const skippedSheets: { sheet: string; reason: string }[] = [];
    const info: Record<string, { mode: SheetMode; hasLabour: boolean; rateIncludesLabour?: boolean; autoIncludesLabour?: boolean }> = {};

    for (const sheet of sheets) {
        const { name, grid } = sheet;
        const opt = options[name] || {};
        let layout: Layout | null = null;
        let mode: SheetMode = "standard";
        if (opt.mapping) {
            layout = layoutFromMapping(opt.mapping);
            mode = "manual";
        } else {
            const d = detectLayout(grid);
            if (d) { layout = d.layout; mode = d.mode; }
        }
        if (!layout) {
            skippedSheets.push({ sheet: name, reason: "Not an item sheet (no description / qty / unit / supply / labour columns)" });
            continue;
        }
        const auto = supplyFormulaIncludesLabour(sheet, layout);
        const includes = opt.rateIncludesLabour ?? auto;   // your explicit choice always wins
        info[name] = { mode, hasLabour: layout.labCol >= 0, rateIncludesLabour: includes, autoIncludesLabour: auto };
        parseSheet(name, grid, layout, rows, checks, {
            textSections: opt.textSections ?? !!layout.flex,
            rateIncludesLabour: includes,
        });
    }
    return { fileName, rows, checks, skippedSheets, info };
}

export async function parseBoqWorkbook(file: File): Promise<ParsedWorkbook> {
    return parseGrids(file.name, await readWorkbookGrids(file));
}

// ── Mapping to the BOM's existing manual-item shape ─────────────────────────
// Same shape the "Import Approved Proposals" feature already saves, so nothing
// downstream (value calculation, approvals, history) needs to change.

export function toBatchItem(row: ImportRow, batchId: string, fileName: string) {
    const productName = row.product ? `${row.product} › ${row.title}` : row.title;
    const name = productName.length > 220 ? productName.slice(0, 219) + "…" : productName;
    const unit = row.unit || "Nos";
    return {
        estimator: "General",
        table_data: {
            product_name: name,
            product_id: null,
            material_id: null,
            category: row.category || "Excel Import",
            finalize_description: row.description,
            finalize_qty: row.qty,
            finalize_rate: row.supplyRate + row.labourRate,
            unit,
            step11_items: [
                {
                    s_no: 1,
                    material_id: null,
                    title: row.title,
                    description: row.description,
                    unit,
                    qty: row.qty,
                    supply_rate: row.supplyRate,
                    install_rate: row.labourRate,
                    manual: true,
                    category: row.category || "Excel Import",
                },
            ],
            // tags so an import can be recognised, de-duplicated and undone
            import_source: "excel",
            import_batch_id: batchId,
            import_file: fileName,
            import_sheet: row.sheet,
            import_row: row.excelRow,
            import_key: row.importKey,
            created_at: new Date().toISOString(),
        },
    };
}