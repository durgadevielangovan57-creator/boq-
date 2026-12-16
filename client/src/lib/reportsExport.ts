import * as XLSX from "xlsx";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";

export interface ColumnDef {
  header: string;
  key: string;
  format?: "currency" | "date" | "number" | "text" | "percentage" | "status";
  align?: "left" | "right" | "center";
  width?: number;
}

export interface ExportMeta {
  reportTitle?: string;
  dateRangeLabel?: string;
  organizationName?: string;
  summaryCards?: { label: string; value: string | number; format?: string }[];
}

/**
 * Format Indian currency: ₹1,23,456.78
 */
export function formatCurrency(amount: number | string | null | undefined): string {
  if (amount === null || amount === undefined || amount === "") return "₹0.00";
  const num =
    typeof amount === "number"
      ? amount
      : parseFloat(String(amount).replace(/[^0-9.-]/g, ""));
  if (isNaN(num)) return "₹0.00";

  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  }).format(num);
}

/**
 * Format compact Indian currency: ₹1.20 Cr, ₹45.60 L, ₹12.5 K
 */
export function formatCompactCurrency(amount: number | string | null | undefined): string {
  if (amount === null || amount === undefined || amount === "") return "₹0";
  const num =
    typeof amount === "number"
      ? amount
      : parseFloat(String(amount).replace(/[^0-9.-]/g, ""));
  if (isNaN(num)) return "₹0";

  const absNum = Math.abs(num);
  const sign = num < 0 ? "-" : "";

  if (absNum >= 10000000) {
    return `${sign}₹${(absNum / 10000000).toFixed(2)} Cr`;
  }
  if (absNum >= 100000) {
    return `${sign}₹${(absNum / 100000).toFixed(2)} L`;
  }
  if (absNum >= 1000) {
    return `${sign}₹${(absNum / 1000).toFixed(1)} K`;
  }
  return `${sign}₹${absNum.toFixed(0)}`;
}

/**
 * Format date: 16 Dec 2026
 */
export function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "-";
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return String(dateStr);
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  } catch {
    return String(dateStr);
  }
}

export function formatPdfCurrency(amount: number | string | null | undefined): string {
  if (amount === null || amount === undefined || amount === "") return "Rs. 0.00";
  const num =
    typeof amount === "number"
      ? amount
      : parseFloat(String(amount).replace(/[^0-9.-]/g, ""));
  if (isNaN(num)) return "Rs. 0.00";
  const sign = num < 0 ? "-" : "";
  const formatted = Math.abs(num).toLocaleString("en-IN", {
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  });
  return `${sign}Rs. ${formatted}`;
}

export function formatCellText(col: ColumnDef, val: any, forPdf = false): string {
  if (val === null || val === undefined || val === "") return "-";
  if (col.format === "currency") return forPdf ? formatPdfCurrency(val) : formatCurrency(val);
  if (col.format === "date") return formatDate(val);
  if (col.format === "percentage") return val !== undefined && val !== null ? `${val}%` : "0%";
  if (col.format === "number") {
    const n = Number(val);
    return Number.isFinite(n) ? n.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : String(val);
  }
  if (col.format === "status") {
    return String(val).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return String(val);
}

/**
 * Export data to Excel (.xlsx) with report title, organization, and date range header.
 */
export function exportToExcel(
  filename: string,
  sheetTitle: string,
  columns: ColumnDef[],
  rows: any[],
  meta?: ExportMeta
) {
  try {
    const title = meta?.reportTitle || sheetTitle;
    const org = meta?.organizationName || "BuildEstimate";
    const period = meta?.dateRangeLabel ? `Period: ${meta.dateRangeLabel}` : "All Periods";
    const generated = `Generated: ${new Date().toLocaleString("en-IN")}`;

    const aoa: any[][] = [
      [org],
      [title],
      [`${period}   |   ${generated}   |   Records: ${rows.length}`],
      [],
      ["#", ...columns.map((c) => c.header)],
    ];

    rows.forEach((row, idx) => {
      const line: any[] = [idx + 1];
      columns.forEach((col) => {
        const val = row[col.key];
        if (col.format === "currency" || col.format === "number") {
          const n = typeof val === "number" ? val : parseFloat(String(val ?? "").replace(/[^0-9.-]/g, ""));
          line.push(Number.isFinite(n) ? n : 0);
        } else if (col.format === "date") {
          line.push(formatDate(val));
        } else if (col.format === "percentage") {
          line.push(val !== null && val !== undefined && val !== "" ? `${val}%` : "0%");
        } else if (col.format === "status") {
          line.push(formatCellText(col, val));
        } else {
          line.push(val !== null && val !== undefined && val !== "" ? val : "-");
        }
      });
      aoa.push(line);
    });

    const worksheet = XLSX.utils.aoa_to_sheet(aoa);

    // Apply currency format on numeric currency cells (rows starting index 5)
    for (let r = 5; r < aoa.length; r++) {
      columns.forEach((col, cIdx) => {
        if (col.format === "currency") {
          const cellRef = XLSX.utils.encode_cell({ r, c: cIdx + 1 });
          if (worksheet[cellRef] && typeof worksheet[cellRef].v === "number") {
            worksheet[cellRef].z = "₹#,##0.00";
          }
        }
      });
    }

    const colWidths = [{ wch: 6 }];
    columns.forEach((col) => {
      colWidths.push({ wch: Math.max(col.header.length + 4, col.width || 16) });
    });
    worksheet["!cols"] = colWidths;

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, sheetTitle.replace(/[\\/?*[\]]/g, "").slice(0, 31) || "Report");
    XLSX.writeFile(workbook, `${filename.replace(/\.xlsx$/i, "")}.xlsx`);
  } catch (err) {
    console.error("Export to Excel failed:", err);
    alert("Export to Excel encountered an error. Please try again.");
  }
}

/**
 * Export data to CSV (.csv) file
 */
export function exportToCsv(
  filename: string,
  columns: ColumnDef[],
  rows: any[]
) {
  try {
    const headers = ["#", ...columns.map((c) => `"${c.header.replace(/"/g, '""')}"`)].join(",");
    const csvRows = rows.map((row, idx) => {
      const line = [
        idx + 1,
        ...columns.map((col) => {
          const str = formatCellText(col, row[col.key]);
          return `"${str.replace(/"/g, '""')}"`;
        }),
      ];
      return line.join(",");
    });

    const csvContent = "\uFEFF" + [headers, ...csvRows].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `${filename.replace(/\.csv$/i, "")}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  } catch (err) {
    console.error("Export to CSV failed:", err);
    alert("Export to CSV encountered an error. Please try again.");
  }
}

/**
 * Export data to clean black-and-white accounting PDF (.pdf) file
 */
export function exportToPdf(
  filename: string,
  title: string,
  subtitle: string,
  columns: ColumnDef[],
  rows: any[],
  landscape = true,
  orgName = "Concept Trunk Interiors"
) {
  try {
    const useLandscape = landscape || columns.length > 5;
    const doc = new jsPDF({
      orientation: useLandscape ? "landscape" : "portrait",
      unit: "mm",
      format: "a4",
    });

    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const marginX = 10;
    const usableWidth = pageWidth - marginX * 2;
    const black: [number, number, number] = [17, 24, 39];
    const muted: [number, number, number] = [75, 85, 99];
    const headerBg: [number, number, number] = [243, 244, 246];
    const borderGray: [number, number, number] = [209, 213, 219];

    // Header (pure black & white accounting layout)
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(...muted);
    doc.text(orgName.toUpperCase(), marginX, 13);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.setTextColor(...black);
    doc.text(title, marginX, 20);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...muted);
    doc.text(
      `${subtitle} | Currency: INR (Rs.) | Generated: ${new Date().toLocaleString("en-IN")}`,
      marginX,
      25.5
    );

    doc.setDrawColor(...black);
    doc.setLineWidth(0.4);
    doc.line(marginX, 28, pageWidth - marginX, 28);

    const tableHeaders = ["#", ...columns.map((c) => c.header)];
    const tableBody = rows.map((row, idx) => [
      idx + 1,
      ...columns.map((col) => formatCellText(col, row[col.key], true)),
    ]);

    // Compute balanced column widths so wide tables fit cleanly inside usableWidth without clipping
    const indexWidth = 9;
    const availForCols = usableWidth - indexWidth;
    const currCols = columns.filter((c) => c.format === "currency").length;
    const smallNumCols = columns.filter((c) => c.format === "number" || c.format === "percentage").length;
    const dateCols = columns.filter((c) => c.format === "date").length;
    const statusCols = columns.filter((c) => c.format === "status" || c.align === "center").length;
    const textCols = Math.max(columns.length - currCols - smallNumCols - dateCols - statusCols, 0);

    const currWidth = currCols >= 6 ? 25 : 28;
    const smallNumWidth = 15;
    const dateWidth = 21;
    const statusWidth = 20;
    const fixedSum =
      currCols * currWidth +
      smallNumCols * smallNumWidth +
      dateCols * dateWidth +
      statusCols * statusWidth;
    const remainingForText = Math.max(availForCols - fixedSum, textCols * 20);
    const textWidth = textCols > 0 ? remainingForText / textCols : 0;

    const columnStyles: Record<number, any> = {
      0: { halign: "center", cellWidth: indexWidth },
    };
    columns.forEach((col, i) => {
      const isRight =
        col.align === "right" ||
        col.format === "currency" ||
        col.format === "number" ||
        col.format === "percentage";
      const isCenter = !isRight && (col.align === "center" || col.format === "status");

      let cellWidth: number | "auto" = "auto";
      if (col.format === "currency") cellWidth = currWidth;
      else if (col.format === "number" || col.format === "percentage") cellWidth = smallNumWidth;
      else if (col.format === "date") cellWidth = dateWidth;
      else if (isCenter) cellWidth = statusWidth;
      else if (textWidth > 0) cellWidth = textWidth;

      columnStyles[i + 1] = {
        halign: isRight ? "right" : isCenter ? "center" : "left",
        cellWidth,
      };
    });

    autoTable(doc, {
      startY: 31,
      margin: { left: marginX, right: marginX, top: 14, bottom: 14 },
      tableWidth: usableWidth,
      head: [tableHeaders],
      body: tableBody,
      theme: "grid",
      columnStyles,
      didParseCell: (hookData) => {
        // Ensure header alignment matches column data alignment cleanly
        const cs = columnStyles[hookData.column.index];
        if (hookData.section === "head" && cs?.halign) {
          hookData.cell.styles.halign = cs.halign;
        }
      },
      styles: {
        font: "helvetica",
        fontSize: columns.length > 8 ? 7 : 7.5,
        cellPadding: { top: 2.2, right: 2.2, bottom: 2.2, left: 2.2 },
        textColor: black,
        lineColor: borderGray,
        lineWidth: 0.15,
        overflow: "linebreak",
        valign: "middle",
      },
      headStyles: {
        fillColor: headerBg,
        textColor: black,
        fontStyle: "bold",
        fontSize: columns.length > 8 ? 7 : 7.5,
        lineColor: black,
        lineWidth: 0.25,
        valign: "middle",
      },
      alternateRowStyles: {
        fillColor: [250, 250, 250],
      },
      didDrawPage: (data) => {
        const pageCount = (doc.internal as any).getNumberOfPages();
        doc.setFontSize(7.5);
        doc.setTextColor(...muted);
        doc.setDrawColor(...borderGray);
        doc.setLineWidth(0.2);
        doc.line(marginX, pageHeight - 11, pageWidth - marginX, pageHeight - 11);
        doc.text(
          `${orgName} - ${title}`,
          marginX,
          pageHeight - 7
        );
        doc.text(
          `Page ${data.pageNumber} of ${pageCount}`,
          pageWidth - marginX,
          pageHeight - 7,
          { align: "right" }
        );
      },
    });

    doc.save(`${filename.replace(/\.pdf$/i, "")}.pdf`);
  } catch (err) {
    console.error("Export to PDF failed:", err);
    alert("Export to PDF encountered an error. Please try again.");
  }
}

/**
 * Cleanly prints a report (with title, org, date range, summary KPIs, and all filtered rows).
 */
export function printReport(
  title: string,
  subtitle: string,
  columns: ColumnDef[],
  rows: any[],
  summaryCards: { label: string; value: string | number; format?: string }[] = [],
  orgName = "Concept Trunk Interiors"
) {
  const esc = (s: any) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const summaryHtml = summaryCards.length
    ? `<div class="summary">${summaryCards
        .map((c) => {
          const val =
            c.format === "currency"
              ? formatCurrency(c.value)
              : c.format === "number"
              ? Number(c.value || 0).toLocaleString("en-IN")
              : String(c.value ?? "-");
          return `<div class="kpi"><div class="kpi-l">${esc(c.label)}</div><div class="kpi-v">${esc(val)}</div></div>`;
        })
        .join("")}</div>`
    : "";

  const thead = `<tr><th>#</th>${columns
    .map(
      (c) =>
        `<th class="${c.align === "right" || c.format === "currency" || c.format === "number" ? "num" : ""}">${esc(
          c.header
        )}</th>`
    )
    .join("")}</tr>`;

  const tbody = rows
    .map(
      (row, idx) =>
        `<tr><td>${idx + 1}</td>${columns
          .map((c) => {
            const cls = c.align === "right" || c.format === "currency" || c.format === "number" ? "num" : "";
            return `<td class="${cls}">${esc(formatCellText(c, row[c.key]))}</td>`;
          })
          .join("")}</tr>`
    )
    .join("");

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; margin: 24px; font-size: 11px; }
    .org { font-size: 11px; font-weight: 700; color: #374151; text-transform: uppercase; letter-spacing: 0.05em; }
    h1 { font-size: 18px; margin: 4px 0; }
    .sub { color: #6b7280; margin-bottom: 16px; font-size: 11px; }
    .summary { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
    .kpi { border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 12px; min-width: 130px; background: #f9fafb; }
    .kpi-l { font-size: 9px; text-transform: uppercase; color: #6b7280; font-weight: 600; }
    .kpi-v { font-size: 14px; font-weight: 700; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border-bottom: 1px solid #e5e7eb; padding: 6px 8px; text-align: left; }
    th { background: #f3f4f6; font-weight: 600; font-size: 10px; text-transform: uppercase; color: #374151; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    @media print { body { margin: 12px; } }
  </style>
</head>
<body>
  <div class="org">${esc(orgName)}</div>
  <h1>${esc(title)}</h1>
  <div class="sub">${esc(subtitle)} • Printed ${esc(new Date().toLocaleString("en-IN"))}</div>
  ${summaryHtml}
  <table><thead>${thead}</thead><tbody>${tbody}</tbody></table>
</body>
</html>`;

  const w = window.open("", "_blank", "width=1100,height=750");
  if (!w) {
    window.print();
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 250);
}
