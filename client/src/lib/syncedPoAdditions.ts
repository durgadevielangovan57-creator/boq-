import apiFetch from "@/lib/api";
import type { PoChange } from "@/lib/poChanges";

/**
 * Helpers for "add MORE to an already-synced PO".
 * When a user edits a synced PO and adds a new item or raises a quantity, that part is an
 * ADDITION. It is either appended to the same PO as NEW lines (existing lines are never
 * changed) or moved to a separate new PO.
 */
export type PoAddition = {
    materialId: string | null;
    item: string;
    description: string | null;
    unit: string | null;
    hsnCode: string | null;
    sacCode: string | null;
    /** Only the extra quantity when an existing line was increased; the full quantity for a new item. */
    qty: number;
    rate: number;
    discountPercent: number;
    gstPercentage: number;
    /** True when this is extra quantity of a material that is already on the PO. */
    extraOfExisting?: boolean;
};

export const SEPARATE_PO_DRAFT_KEY = "po_separate_draft";

/** Same shape the reason dialog already understands (an addition is an "item_added"). */
export function additionsAsChanges(additions: PoAddition[]): PoChange[] {
    return additions.map((a) => ({
        type: "item_added" as const,
        itemName: a.item,
        oldQty: null,
        newQty: a.qty,
        oldRate: null,
        newRate: a.rate,
    }));
}

/** Saves the additions as new lines on the PO, then pushes ONLY them to the existing Zoho PO. */
export async function appendToSyncedPo(
    poId: string,
    additions: PoAddition[],
    reason: string
): Promise<{ saved: boolean; synced: boolean; message: string }> {
    const res = await apiFetch(`/api/purchase-orders/${poId}/add-items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            reason,
            items: additions.map((a) => ({
                materialId: a.materialId,
                item: a.item,
                description: a.description,
                unit: a.unit || "Nos",
                hsnCode: a.hsnCode,
                sacCode: a.sacCode,
                qty: a.qty,
                rate: a.rate,
                discountPercent: a.discountPercent,
                gstPercentage: a.gstPercentage,
            })),
        }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { saved: false, synced: false, message: data.message || "Failed to add the items." };

    const syncRes = await apiFetch(`/api/zoho-books/purchase-orders/${poId}/sync-new-items`, { method: "POST" });
    const syncData = await syncRes.json().catch(() => ({}));
    if (syncRes.ok) return { saved: true, synced: true, message: "The new items were added in Zoho Books. Existing lines were not changed." };
    return {
        saved: true,
        synced: false,
        message: (syncData.message || "The Zoho update failed.") + " The new items are saved on this PO; use the sync-new-items action to retry.",
    };
}

/** Opens the normal Create Purchase Order screen with these items and vendor already filled in. */
export function startSeparatePo(projectId: string, vendorId: string | null | undefined, additions: PoAddition[]) {
    try {
        sessionStorage.setItem(SEPARATE_PO_DRAFT_KEY, JSON.stringify({ vendorId: vendorId || null, items: additions }));
    } catch {
        /* storage unavailable: the Create PO screen just opens empty */
    }
    window.location.assign(`/purchase-orders/create?projectId=${encodeURIComponent(projectId)}`);
}