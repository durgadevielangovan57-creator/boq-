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

export type ParsedWorkbook = {
    fileName: string;
    rows: ImportRow[];
    checks: SheetCheck[];
    skippedSheets: { sheet: string; reason: string }[];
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

function parseSheet(name: string, grid: any[][], layout: Layout, rows: ImportRow[], checks: SheetCheck[]) {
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
        if (sl && !hasRate && (!hasQty || layout.singleRate)) {
            heading = firstLine(desc, 120);
            headingText = desc;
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
        const supplyRate = num(supRaw) ?? 0;
        const labourRate = num(labRaw) ?? 0;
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

export async function parseBoqWorkbook(file: File): Promise<ParsedWorkbook> {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array", cellDates: false });
    const rows: ImportRow[] = [];
    const checks: SheetCheck[] = [];
    const skippedSheets: { sheet: string; reason: string }[] = [];

    for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        const grid = XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, raw: true, defval: null, blankrows: true });
        const layout = findLayout(grid) || findHeaderlessLayout(grid);
        if (!layout) {
            skippedSheets.push({ sheet: name, reason: "Not an item sheet (no description / qty / unit / supply / labour columns)" });
            continue;
        }
        parseSheet(name, grid, layout, rows, checks);
    }
    return { fileName: file.name, rows, checks, skippedSheets };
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