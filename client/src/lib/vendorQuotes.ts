import apiFetch from "@/lib/api";

export async function vqApi<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
    const res = await apiFetch(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.message || "Request failed"), { code: data.code });
    return data as T;
}

export const rupees = (v: unknown) =>
    v === null || v === undefined || v === "" ? "—" : `₹${Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Quantity x rate, or null while either one is missing. Taxes are not included. */
export function lineAmount(quantity: unknown, rate: unknown): number | null {
    const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";
    if (blank(quantity) || blank(rate)) return null;
    const n = Number(quantity) * Number(rate);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export const quoteTotal = (amounts: (number | null)[]) =>
    Math.round(amounts.reduce<number>((sum, a) => sum + (a ?? 0), 0) * 100) / 100;

export function changeType(type: string, current: unknown, proposed: unknown) {
    if (type === "new") return { label: "New material", className: "border-emerald-300 bg-emerald-50 text-emerald-800" };
    if (proposed === "" || proposed === null || Number(proposed) === Number(current))
        return { label: "Rate unchanged", className: "border-slate-300 bg-slate-50 text-slate-600" };
    return { label: "Rate changed", className: "border-amber-300 bg-amber-50 text-amber-800" };
}

export const STATUS_LABEL: Record<string, string> = {
    draft: "Draft",
    pending: "Pending approval",
    approved: "Approved",
    rejected: "Rejected",
    partially_approved: "Partly approved",
    not_required: "No change",
};