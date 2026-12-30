import ExcelJS from "exceljs";
import * as XLSX from "xlsx";

// Blank Excel templates for Bulk Upload and Generate BOM -> Import from Excel.
// The data sheet is first, its headings are in row 1 and it has no sample rows.

type Column = { header: string; width: number; required?: boolean; text?: boolean; help: string };

const BLANK_ROWS = 200;
const HEADER_FILL = "FF1E293B";
const REQUIRED_FILL = "FF047857";

async function download(fileName: string, sheetName: string, cols: Column[], steps: string[]) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = cols.map((c) => ({ width: c.width, style: c.text ? { numFmt: "@" } : {} }));
    const header = ws.getRow(1);
    cols.forEach((c, i) => {
        const cell = header.getCell(i + 1);
        cell.value = c.header;
        cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? REQUIRED_FILL : HEADER_FILL } };
    });
    for (let r = 2; r <= BLANK_ROWS + 1; r++) {
        cols.forEach((c, i) => {
            if (c.text) ws.getRow(r).getCell(i + 1).numFmt = "@";
        });
    }

    const help = wb.addWorksheet("Instructions");
    help.columns = [{ width: 24 }, { width: 12 }, { width: 70 }];
    help.addRow(["Column", "Required", "What to enter"]).font = { bold: true };
    cols.forEach((c) => help.addRow([c.header, c.required ? "Yes" : "No", c.help]));
    help.addRow([]);
    steps.forEach((step) => help.addRow([step]));

    const buf = await wb.xlsx.writeBuffer();
    const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
}

// Same column ORDER as the Bulk Upload grid, because rows are copied and pasted into it.
const PASTE_STEPS = [
    "1. Fill in the first sheet, one row each.",
    "2. Do not rename the headings.",
    "3. Save the file, then choose it with Import Excel in Bulk Upload.",
    "4. Check the grid, then Preview and Confirm.",
];

const col = (header: string, help: string, extra: Partial<Column> = {}): Column => ({ header, help, width: 20, ...extra });

export const downloadMaterialTemplate = () =>
    download("Bulk_Materials_Template.xlsx", "Materials", [
        col("Name", "Material name.", { required: true, width: 34 }),
        col("Code", "Leave blank to create it from the name.", { text: true }),
        col("Unit", "Nos, Kg, Sqft and so on."),
        col("Rate", "Numbers only, without commas."),
        col("Category", "Category name."),
        col("Subcategory", "Subcategory name."),
        col("Shop Name", "Name of the shop."),
        col("Vendor Category", "Vendor category name."),
        col("Tax Code Type", "Type of tax code."),
        col("Tax Code Value", "The tax code.", { text: true }),
        col("Brand", "Brand name."),
        col("Technical Specification", "Grade, size or other details.", { width: 44 }),
    ], PASTE_STEPS);

export const downloadShopTemplate = () =>
    download("Bulk_Shops_Template.xlsx", "Shops", [
        col("Name", "Shop name.", { required: true, width: 34 }),
        col("Location", "Street or area."),
        col("City", "City.", { required: true }),
        col("State", "State."),
        col("Country", "Country."),
        col("Pincode", "Postal code.", { text: true }),
        col("Phone Code", "For example +91.", { text: true }),
        col("Contact Number", "Phone number.", { text: true }),
        col("GST No", "GSTIN.", { text: true }),
        col("Vendor Category", "Vendor category name."),
    ], PASTE_STEPS);

// Headings here are the ones the BOM importer recognises (pages/CreateBoq/excelBoqImport.ts).
export const downloadBomTemplate = () =>
    download("BOM_Import_Template.xlsx", "BOQ", [
        col("Sl No", "Number every item: 1, 2, 3. A row without a number is treated as part of the item above.", { required: true, width: 8 }),
        col("Product", "Short item name (optional).", { width: 30 }),
        col("Description", "Item description.", { required: true, width: 50 }),
        col("Unit", "Nos, Sqft, Rmt and so on. Blank is taken as Nos.", { width: 10 }),
        col("Qty", "Number above 0.", { required: true, width: 12 }),
        col("Supply Rate", "Material rate per unit. Enter a supply rate, a labour rate or both.", { width: 16 }),
        col("Labour Rate", "Labour rate per unit. Do not include it again in the supply rate.", { width: 16 }),
    ], [
        "1. Fill in the 'BOQ' sheet, one item per row.",
        "2. Do not rename, move or delete the heading row.",
        "3. Optional category: a row with a capital letter (A, B, C) in Sl No and the category name in Description.",
        "4. Save, then upload the file with Import from Excel.",
    ]);

/** Reads the first sheet and matches its headings (row 1) to the grid columns. Values are returned as text. */
export async function readUploadFile(file: File, headers: string[], labels: Record<string, string>) {
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    const grid = XLSX.utils.sheet_to_json<any[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: "" });
    const clean = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const titles = (grid[0] || []).map(clean);
    const columnOf = headers.map((h) => titles.findIndex((t) => t !== "" && (t === clean(h) || t === clean(labels[h] || h))));
    if (columnOf[headers.indexOf("name")] < 0) {
        throw new Error("No 'Name' heading found in row 1 of the first sheet. Please use the downloaded template.");
    }
    return grid
        .slice(1)
        .map((row) => Object.fromEntries(headers.map((h, i) => [h, columnOf[i] < 0 ? "" : String(row[columnOf[i]] ?? "").trim()])) as Record<string, string>)
        .filter((row) => Object.values(row).some(Boolean));
}