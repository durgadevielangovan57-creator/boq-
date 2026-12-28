import ExcelJS from "exceljs";

// Blank Excel template for "Import from Excel" in the New Quote dialogs.
//
// Keep these rules, or the upload stops mapping automatically:
//  - the items sheet must be the FIRST sheet (the importer only reads that one);
//  - the column headers must be in row 1 (no title or banner rows above them);
//  - no sample rows on the items sheet, or they get imported as real items;
//  - header names must match the importer's auto-mapping keywords.

type Column = {
    header: string;
    width: number;
    align: "left" | "center" | "right";
    required?: boolean;
    numeric?: { format: string; allowZero: boolean };
    help: string;
    example: string | number;
};

const BLANK_ROWS = 200; // pre-formatted rows; rows typed below these still import

const HEADER_FILL = "FF1E293B";
const REQUIRED_FILL = "FF047857";
const BORDER = "FFCBD5E1";

const border = (argb: string): Partial<ExcelJS.Borders> => ({
    top: { style: "thin", color: { argb } },
    left: { style: "thin", color: { argb } },
    bottom: { style: "thin", color: { argb } },
    right: { style: "thin", color: { argb } },
});

function columns(includeRate: boolean): Column[] {
    return [
        { header: "Item Name", width: 40, align: "left", required: true, help: "Item or material name. Rows without a name are skipped.", example: "OPC 53 Grade Cement" },
        { header: "Specification", width: 46, align: "left", help: "Grade, size, make or any technical detail.", example: "50 kg bag, IS 12269" },
        { header: "UOM", width: 12, align: "center", help: "Unit of measure: Kg, Nos, Bag, Sqft and so on.", example: "Bag" },
        { header: "Quantity", width: 14, align: "right", numeric: { format: "#,##0.###", allowZero: false }, help: "Number above 0. Left blank, it is taken as 1.", example: 100 },
        ...(includeRate
            ? [{ header: "Rate", width: 16, align: "right", numeric: { format: "#,##0.00", allowZero: true }, help: "Your rate per unit, numbers only.", example: 385 } as Column]
            : []),
        { header: "Description", width: 46, align: "left", help: "Extra notes (optional).", example: "Fresh stock only" },
    ];
}

export function buildQuoteItemTemplate({ includeRate = false }: { includeRate?: boolean } = {}) {
    const cols = columns(includeRate);
    const wb = new ExcelJS.Workbook();
    wb.creator = "BOQ App";
    wb.created = new Date();

    // ---- Sheet 1: the items to fill in ----
    const ws = wb.addWorksheet("Items", {
        views: [{ state: "frozen", ySplit: 1 }],
        pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:1" },
    });
    ws.columns = cols.map((c) => ({ width: c.width }));

    const header = ws.getRow(1);
    header.height = 24;
    cols.forEach((c, i) => {
        const cell = header.getCell(i + 1);
        cell.value = c.header;
        cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? REQUIRED_FILL : HEADER_FILL } };
        cell.alignment = { vertical: "middle", horizontal: c.align, indent: 1 };
        cell.border = border(HEADER_FILL);
    });

    for (let r = 2; r <= BLANK_ROWS + 1; r++) {
        cols.forEach((c, i) => {
            const cell = ws.getRow(r).getCell(i + 1);
            cell.border = border(BORDER);
            cell.alignment = { vertical: "top", horizontal: c.align, indent: 1, wrapText: true };
            if (c.numeric) {
                cell.numFmt = c.numeric.format;
                cell.dataValidation = {
                    type: "decimal",
                    operator: c.numeric.allowZero ? "greaterThanOrEqual" : "greaterThan",
                    formulae: [0],
                    allowBlank: true,
                    showErrorMessage: true,
                    errorTitle: `Invalid ${c.header}`,
                    error: c.numeric.allowZero ? "Enter a number, 0 or more." : "Enter a number above 0.",
                };
            }
        });
    }

    // ---- Sheet 2: instructions (never imported) ----
    const help = wb.addWorksheet("Instructions", {
        pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    help.columns = [{ width: 18 }, { width: 12 }, { width: 58 }, { width: 28 }];

    const addHelpRow = (values: (string | number)[], isHeader = false) => {
        const row = help.addRow(values);
        row.eachCell((cell) => {
            cell.border = border(BORDER);
            cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
            if (isHeader) {
                cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
                cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_FILL } };
            }
        });
    };

    addHelpRow(["Column", "Required", "What to enter", "Example"], true);
    cols.forEach((c) => addHelpRow([c.header, c.required ? "Yes" : "No", c.help, c.example]));

    help.addRow([]);
    [
        "1. Fill in the 'Items' sheet, one item per row.",
        "2. Do not rename, move or delete the header row, and keep 'Items' as the first sheet.",
        "3. Save the file, then upload it using 'Import from Excel'.",
    ].forEach((text) => {
        const row = help.addRow([text]);
        help.mergeCells(`A${row.number}:D${row.number}`);
    });

    return wb;
}

export async function downloadQuoteItemTemplate(options: { includeRate?: boolean } = {}) {
    const buf = await buildQuoteItemTemplate(options).xlsx.writeBuffer();
    const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "Quote_Items_Template.xlsx";
    a.click();
    URL.revokeObjectURL(url);
}