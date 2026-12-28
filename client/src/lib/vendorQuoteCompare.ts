// Lines up the items of several vendor quotes for side-by-side comparison. Read-only.

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

const rateOf = (item: any): number | null =>
    item.proposed_rate === null || item.proposed_rate === undefined || item.proposed_rate === "" ? null : Number(item.proposed_rate);

export type CompareRow = {
    key: string;
    name: string;
    unit: string;
    cells: Record<string, any>; // quote id -> that quote's item
    lowest: number | null; // set only when there are at least two different rates
    highest: number | null;
    differs: boolean; // brand or specification is not the same in every quote
};

/**
 * One row per item. Items match on name + unit (rates for different units are not
 * comparable). When a quote has the same name twice, brand and spec pick the row.
 */
export function buildComparison(quotes: any[]) {
    const rows: CompareRow[] = [];
    for (const quote of quotes) {
        for (const item of quote.items) {
            const score = (row: CompareRow) =>
                Object.values(row.cells).reduce((best: number, other: any) => Math.max(best,
                    (norm(other.brandname) === norm(item.brandname) ? 2 : 0) +
                    (norm(other.technicalspecification) === norm(item.technicalspecification) ? 1 : 0)), 0);
            const key = `${norm(item.name)}|${norm(item.unit)}`;
            let row = rows
                .filter((r) => r.key === key && !r.cells[quote.id])
                .sort((a, b) => score(b) - score(a))[0];
            if (!row) {
                row = { key, name: item.name, unit: item.unit || "", cells: {}, lowest: null, highest: null, differs: false };
                rows.push(row);
            }
            row.cells[quote.id] = item;
        }
    }

    for (const row of rows) {
        const items = Object.values(row.cells);
        // Rejected rates are shown, but never picked as the lowest or highest.
        const rates = items.filter((i) => i.decision !== "rejected").map(rateOf).filter((r): r is number => r !== null);
        if (rates.length > 1 && Math.min(...rates) !== Math.max(...rates)) {
            row.lowest = Math.min(...rates);
            row.highest = Math.max(...rates);
        }
        row.differs = new Set(items.map((i) => `${norm(i.brandname)}|${norm(i.technicalspecification)}`)).size > 1;
    }

    // Items that every selected quote has priced.
    const common = rows.filter((r) => quotes.every((q) => r.cells[q.id] && rateOf(r.cells[q.id]) !== null));

    const summary = quotes.map((quote) => ({
        quoteId: quote.id as string,
        total: quote.items.reduce((sum: number, i: any) => sum + (rateOf(i) ?? 0) * Number(i.quantity ?? 1), 0),
        // Same quantity for every vendor (taken from the first selected quote), so the figures are comparable.
        commonTotal: common.reduce((sum, r) => sum + rateOf(r.cells[quote.id])! * Number(r.cells[quotes[0].id].quantity ?? 1), 0),
        lowestCount: rows.filter((r) => r.lowest !== null && r.cells[quote.id] &&
            r.cells[quote.id].decision !== "rejected" && rateOf(r.cells[quote.id]) === r.lowest).length,
    }));

    return { rows, summary, commonCount: common.length };
}