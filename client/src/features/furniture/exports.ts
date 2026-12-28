import ExcelJS from "exceljs";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { SECTIONS, amount, quantity, summarise, type Charges, type Line } from "./boq";
import { materialList } from "./recipes";

// Header layout and company details match the Finalize BOQ downloads.
const COMPANY = "CONCEPT TRUNK INTERIORS";
const ADDRESS = "No. 12/36, Indira Gandhi Street, Medavakkam, Chennai – 600100";
const TAX_IDS = "GSTN: 33ASOPS5560M1Z1   |   PAN: ASOPS5560M";
const HEAD = ["S.No", "Description", "Unit", "Nos", "Length", "Breadth", "Height", "Qty", "Rate", "Amount"];

export interface Doc { project: string; client?: string; lines: Line[]; charges: Charges; }
type Cell = string | number;

const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fileName = (d: Doc, ext: string) => `${(d.project || "Construction").replace(/[\\/:*?"<>|]/g, "-")}_BOQ.${ext}`;

/** Section headings (a string) and item rows, numbered in section order. */
function body(d: Doc): (string | Cell[])[] {
    const out: (string | Cell[])[] = [];
    let n = 0;
    SECTIONS.forEach((s) => {
        const lines = d.lines.filter((l) => l.section === s && (l.description || amount(l)));
        if (!lines.length) return;
        out.push(s);
        lines.forEach((l) => out.push([++n, l.description, l.unit, l.nos, l.length || "", l.breadth || "", l.height || "", +quantity(l).toFixed(2), l.rate, amount(l)]));
    });
    return out;
}

function totals(d: Doc): [string, number][] {
    const s = summarise(d.lines, d.charges);
    return [["Subtotal", s.subtotal], ...([["Overhead", s.overhead], ["Contingency", s.contingency], ["Profit", s.profit], ["GST", s.gst]] as [string, number][]).filter(([, v]) => v), ["Grand Total", s.total]];
}

async function logo(): Promise<string | null> {
    try {
        const res = await fetch("/image.png");
        if (!res.ok) return null;
        const blob = await res.blob();
        return await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result as string); r.onerror = () => done(null); r.readAsDataURL(blob); });
    } catch { return null; }
}

export async function downloadPdf(d: Doc) {
    const image = await logo();
    const doc = new jsPDF({ orientation: "landscape" });
    const width = doc.internal.pageSize.getWidth();
    doc.setLineWidth(0.5);
    doc.line(10, 8, width - 10, 8); doc.line(10, 8, 10, 36); doc.line(width - 10, 8, width - 10, 36);
    if (image) {
        try { const p = doc.getImageProperties(image); const w = Math.min((p.width / p.height) * 22, 55); doc.addImage(image, "PNG", 12, 11, w, (p.height / p.width) * w); } catch { /* keep the header without a logo */ }
    }
    const text = (t: string, x: number, y: number, size: number, bold: boolean, align: "center" | "right") => {
        doc.setFontSize(size); doc.setFont("helvetica", bold ? "bold" : "normal"); doc.text(t, x, y, { align });
    };
    text(COMPANY, width / 2, 19, 15, true, "center");
    text(ADDRESS, width / 2, 25, 8, false, "center");
    text(TAX_IDS, width / 2, 30, 8, true, "center");
    text(`Project: ${d.project || "-"}`, width - 12, 15, 8, true, "right");
    text(`Client: ${d.client || "-"}`, width - 12, 21, 8, false, "right");
    text(`Date: ${new Date().toLocaleDateString("en-IN")}`, width - 12, 27, 8, false, "right");

    const grid = {
        theme: "grid" as const, margin: { left: 10, right: 10 }, styles: { fontSize: 9, lineColor: 0, lineWidth: 0.3, textColor: 0, cellPadding: 1.8, valign: "middle" as const },
        headStyles: { fillColor: [220, 220, 220] as [number, number, number], fontStyle: "bold" as const, halign: "center" as const }
    };
    const right = { halign: "right" as const }, center = { halign: "center" as const };
    autoTable(doc, {
        ...grid, startY: 36, head: [HEAD],
        body: body(d).map((r) => typeof r === "string"
            ? [{ content: r, colSpan: 10, styles: { fontStyle: "bold", fillColor: [242, 242, 242] } }]
            : r.map((v, i) => (i >= 8 ? money(v as number) : String(v)))),
        foot: totals(d).map(([label, v]) => [{ content: label, colSpan: 9, styles: right }, { content: money(v), styles: right }]),
        showFoot: "lastPage", footStyles: { fillColor: [220, 220, 220], fontStyle: "bold" },
        columnStyles: {
            0: { cellWidth: 12, ...center }, 2: { cellWidth: 14, ...center }, 3: { cellWidth: 13, ...center }, 4: { cellWidth: 18, ...right }, 5: { cellWidth: 18, ...right },
            6: { cellWidth: 18, ...right }, 7: { cellWidth: 20, ...right }, 8: { cellWidth: 26, ...right }, 9: { cellWidth: 32, ...right }
        },
    });
    const needed = materialList(d.lines);
    if (needed.length) autoTable(doc, {
        ...grid, startY: (doc as any).lastAutoTable.finalY + 8, tableWidth: 140,
        head: [["Material needed", "Quantity", "Unit"]], body: needed.map((r) => [r.name, money(r.qty), r.unit]), columnStyles: { 1: right, 2: center }
    });
    doc.save(fileName(d, "pdf"));
}

export async function downloadExcel(d: Doc) {
    const book = new ExcelJS.Workbook();
    const ws = book.addWorksheet("BOQ", { pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    ws.columns = [8, 50, 8, 8, 10, 10, 10, 12, 14, 18].map((w) => ({ width: w }));
    const edge = { style: "thin" as const };
    const border = { top: edge, left: edge, bottom: edge, right: edge };
    const fill = (argb: string) => ({ type: "pattern" as const, pattern: "solid" as const, fgColor: { argb } });

    [COMPANY, ADDRESS, TAX_IDS, `Project: ${d.project || "-"}    Client: ${d.client || "-"}    Date: ${new Date().toLocaleDateString("en-IN")}`].forEach((t, i) => {
        ws.mergeCells(i + 1, 1, i + 1, 10);
        const c = ws.getCell(i + 1, 1);
        c.value = t; c.alignment = { horizontal: i === 3 ? "right" : "center", vertical: "middle" };
        c.font = { bold: i !== 1, size: i === 0 ? 16 : 10 };
        ws.getRow(i + 1).height = i === 0 ? 28 : 18;
    });
    const image = await logo();
    if (image) ws.addImage(book.addImage({ base64: image, extension: "png" }), { tl: { col: 0.2, row: 0.2 }, ext: { width: 130, height: 60 } });

    const addRow = (values: Cell[], style: { bold?: boolean; color?: string } = {}) => {
        const row = ws.addRow(values);
        for (let i = 1; i <= 10; i++) {
            const c = row.getCell(i);
            c.border = border; c.font = { bold: style.bold };
            if (style.color) c.fill = fill(style.color);
            c.alignment = { vertical: "middle", wrapText: true, horizontal: i === 2 ? "left" : i === 1 || i === 3 || i === 4 ? "center" : "right" };
            if (i >= 8 && typeof c.value === "number") c.numFmt = "#,##0.00";
        }
        return row;
    };
    addRow(HEAD, { bold: true, color: "FFDCDCDC" }).eachCell((c) => (c.alignment = { horizontal: "center", vertical: "middle" }));
    body(d).forEach((r) => {
        if (typeof r !== "string") return addRow(r);
        const row = addRow([r], { bold: true, color: "FFF2F2F2" });
        ws.mergeCells(row.number, 1, row.number, 10);
        row.getCell(1).alignment = { horizontal: "left" };
    });
    totals(d).forEach(([label, v]) => {
        const row = addRow([label, "", "", "", "", "", "", "", "", v], { bold: true, color: "FFDCDCDC" });
        ws.mergeCells(row.number, 1, row.number, 9);
        row.getCell(1).alignment = { horizontal: "right" };
    });

    const needed = materialList(d.lines);
    if (needed.length) {
        const sheet = book.addWorksheet("Materials");
        sheet.columns = [{ width: 36 }, { width: 16 }, { width: 10 }];
        [["Material", "Quantity", "Unit"], ...needed.map((r) => [r.name, +r.qty.toFixed(2), r.unit])].forEach((values, i) => {
            sheet.addRow(values).eachCell((c) => { c.border = border; c.font = { bold: i === 0 }; if (!i) c.fill = fill("FFDCDCDC"); });
        });
    }

    const url = URL.createObjectURL(new Blob([await book.xlsx.writeBuffer()], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    const a = document.createElement("a");
    a.href = url; a.download = fileName(d, "xlsx"); a.click();
    URL.revokeObjectURL(url);
}