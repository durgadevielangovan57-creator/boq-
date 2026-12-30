/**
 * Clone = open the New Quote form pre-filled from another quote. Nothing is saved
 * until the supplier presses a button, and saving uses the normal create API.
 */

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
// Same rule as the server: same name, and same brand (a blank brand matches any).
const sameItem = (n1: unknown, b1: unknown, n2: unknown, b2: unknown) =>
    norm(n1) === norm(n2) && (!norm(b1) || !norm(b2) || norm(b1) === norm(b2));

const copyTitle = (title: unknown) => `${String(title || "Quote").slice(0, 192)} (Clone)`;

/** From one of the supplier's own quotes. */
export function cloneFromOwnQuote(q: any) {
    return {
        title: copyTitle(q.title), notes: q.notes, valid_until: q.valid_until, shop_id: q.shop_id, items: q.items || [],
        delivery_schedule: q.delivery_schedule, delivery_date: q.delivery_date,
        completion_period: q.completion_period, payment_terms: q.payment_terms,
    };
}

/** From a quote sent by the admin: its items, with the rates the supplier entered. */
export function cloneFromReceivedQuote(detail: { quote: any; items?: any[]; myResponses?: any[] }) {
    const { quote, items = [], myResponses = [] } = detail;
    return {
        title: copyTitle(quote.title),
        notes: quote.description,
        valid_until: null,
        shop_id: "",
        items: items.map((it) => {
            const mine = myResponses.find((r) => r.item_id === it.id);
            return {
                material_id: null,
                name: it.item_name || "",
                unit: it.uom,
                technicalspecification: it.spec || it.description || "",
                quantity: it.quantity ?? null,
                current_rate: null,
                proposed_rate: mine?.rate ?? null,
                remarks: mine?.remarks,
            };
        }),
    };
}

/**
 * Re-links cloned lines to the shop's materials as they are today. The server
 * rejects a "new" item the shop already has, and an "existing" item it no longer has.
 */
export function matchToCatalog(items: any[], materials: any[]) {
    const used = new Set<string>();
    return items.map((it) => {
        const own =
            materials.find((m) => m.id === it.materialId) ||
            materials.find((m) => sameItem(it.itemName, it.brandname, m.name, m.brandname) || sameItem(it.itemName, it.brandname, m.own_name, m.brandname));
        if (!own || used.has(own.id)) return { ...it, materialId: undefined, currentRate: null };
        used.add(own.id);
        const current = own.rate === null ? null : Number(own.rate);
        return {
            ...it, materialId: own.id, itemName: own.name, uom: own.unit || "",
            spec: own.technicalspecification || "", currentRate: current,
            hsn_code: own.hsn_code || it.hsn_code, sac_code: own.sac_code || it.sac_code,
            rate: it.rate || (current === null ? "" : String(current)),
        };
    });
}