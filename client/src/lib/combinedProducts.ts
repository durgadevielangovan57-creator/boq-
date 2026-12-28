// Combined products: a display-level grouping stored as table_data.combined_group.
// Member items are never merged or recalculated.
import { parseTableData } from "@/pages/CreateBoq/utils";

export type CombinedGroup = { id: string; name: string; lead?: string; unit?: string; hsn?: string; sac?: string; description?: string };

export const codeOf = (td: any, key: "hsn" | "sac"): string =>
    td[`${key}_code`] || (String(td.hsn_sac_type || "").toLowerCase() === key ? td.hsn_sac_code || td.tax_code_value : "") || "";

/** What the combined product shows: the chosen values, else the first product's. */
export function groupDetails(items: { table_data?: any }[]) {
    const td = parseTableData(items[0].table_data);
    const g: Partial<CombinedGroup> = td.combined_group || {};
    return {
        unit: g.unit || String(td.configBasis?.requiredUnitType || td.unit || "Nos"),
        hsn: g.hsn ?? codeOf(td, "hsn"),
        sac: g.sac ?? codeOf(td, "sac"),
        description: g.description ?? String(td.finalize_description || td.subcategory || ""),
        qty: Number(td.targetRequiredQty) || 1,
    };
}

/** Entries in list order; members of one group share an entry. Groups under 2 count as single. */
export function clusterItems<T extends { table_data?: any }>(items: T[]): { group: CombinedGroup | null; items: T[] }[] {
    const byId = new Map<string, { group: CombinedGroup | null; items: T[] }>();
    const out: { group: CombinedGroup | null; items: T[] }[] = [];
    items.forEach(item => {
        const g: CombinedGroup | null = parseTableData(item.table_data).combined_group || null;
        const found = g && byId.get(g.id);
        if (found) { found.items.push(item); return; }
        const entry = { group: g, items: [item] };
        if (g) byId.set(g.id, entry);
        out.push(entry);
    });
    out.forEach(e => {
        if (e.items.length < 2) e.group = null;
        const lead = e.group?.lead;
        if (lead) e.items.sort((a: any, b: any) => Number(b.id === lead) - Number(a.id === lead));
    });
    return out;
}

export function summarize(items: { table_data?: any }[], total: number) {
    const { qty, unit } = groupDetails(items);
    return { total, qty, unit, qtyLabel: `${Number(qty.toFixed(2))} ${unit}`, rate: total / qty };
}

export type ExportBlock = { item: any; start: number; end: number; lines: number; total: number; adj: number };
type Summary = ReturnType<typeof summarize>;

/** Rearranges already-calculated export rows so each group prints as one entry. */
export function mergeCombinedRows(rows: any[], blocks: ExportBlock[], fmt: {
    header: (sl: string, name: string, s: Summary, tds: any[]) => any;
    adjustment: (v: number) => any;
    total: (v: number) => any;
    spacer?: () => any;
}): any[] {
    const entries = clusterItems(blocks.map(b => b.item));
    if (!entries.some(e => e.group)) return rows;
    const setSl = (row: any, sl: string) => {
        row[0] = typeof row[0] === "object" ? { ...row[0], content: sl } : sl;
    };
    const out = rows.slice(0, blocks[0].start);
    entries.forEach((entry, i) => {
        const sl = String(i + 1);
        const members = blocks.filter(b => entry.items.includes(b.item));
        let n = 0;
        const lines: any[] = [];
        members.forEach(b => rows.slice(b.start + 1, b.start + 1 + b.lines).forEach(r => {
            setSl(r, `${sl}.${++n}`);
            lines.push(r);
        }));
        if (!entry.group) {
            const b = members[0];
            setSl(rows[b.start], sl);
            out.push(...rows.slice(b.start, b.end));
            return;
        }
        const total = members.reduce((a, b) => a + b.total, 0);
        const adj = members.reduce((a, b) => a + (Math.abs(b.adj) >= 0.01 ? b.adj : 0), 0);
        out.push(fmt.header(sl, entry.group.name, summarize(entry.items, total), entry.items.map((it: any) => parseTableData(it.table_data))), ...lines);
        if (Math.abs(adj) >= 0.01) out.push(fmt.adjustment(adj));
        out.push(fmt.total(total));
        if (fmt.spacer) out.push(fmt.spacer());
    });
    out.push(...rows.slice(blocks[blocks.length - 1].end));
    return out;
}

/** Merges export rows (one per item, cells named by `cols`). `from` gives each new row's first source index. */
export function mergeTableRows(rows: any[][], items: { table_data?: any }[], cols: string[]) {
    const from: number[] = [];
    const out = clusterItems(items).map((entry, n) => {
        const members = entry.items.map(i => rows[items.indexOf(i)]);
        from.push(items.indexOf(entry.items[0]));
        const serial = (v: any) => (typeof v === "string" ? String(n + 1) : n + 1);
        if (!entry.group) return members[0].map((v, c) => cols[c] === "S.No" ? serial(v) : v);
        const col = (name: string) => members.map(r => r[cols.indexOf(name)]);
        const sum = (values: any[]) => values.reduce((a, v) => a + (Number(v) || 0), 0);
        const d = groupDetails(entry.items);
        const qty = cols.includes("Qty") ? Number(members[0][cols.indexOf("Qty")]) || d.qty : d.qty;
        const unit = entry.group.unit || (cols.includes("Unit") ? String(members[0][cols.indexOf("Unit")]) : d.unit);
        const total = sum(col(cols.includes("Total") ? "Total" : "Total Value (₹)"));
        return cols.map((name, c) => {
            const values = members.map(r => r[c]);
            const like = (v: number) => (typeof values[0] === "string" ? v.toFixed(2) : Number(v.toFixed(2)));
            if (name === "S.No") return serial(values[0]);
            if (name === "Product / Material") return entry.group!.name;
            if (name === "Unit") return unit;
            if (name === "HSN") return d.hsn || "—";
            if (name === "SAC") return d.sac || "—";
            if (name.startsWith("Description")) return d.description;
            if (name === "Qty") return like(qty);
            if (name === "Rate" || name === "Rate / Unit") return qty ? like(total / qty) : "";
            if (name === "Override Rate") return "";
            if (values.every(v => v !== "" && !isNaN(Number(v)))) return like(sum(values));
            return Array.from(new Set(values.filter(v => v && v !== "—"))).join(", ");
        });
    });
    return { rows: out, from };
}