import { AlertTriangle } from "lucide-react";

/**
 * Loud marker for DIRECT purchase orders (created with "Create Purchase Order", not generated
 * from the BOQ) so an Admin can't miss that the PO bypasses the generated-PO flow, and sees the
 * reason the requester gave plus how its items compared with the project budget.
 *
 * Works from the raw purchase_orders fields: direct_po_reason, direct_po_budget_status,
 * direct_po_flags (all added by the direct-PO budget check; any may be empty on older POs).
 */
export interface DirectPoInfo {
    directReason?: string | null;
    directStatus?: string | null;
    directFlags?: any;
}

const STATUS_TEXT: Record<string, { label: string; cls: string }> = {
    within_budget: { label: "Items already covered by generated POs", cls: "bg-red-600 text-white" },
    over_budget: { label: "Exceeds project budget", cls: "bg-amber-500 text-white" },
    not_in_budget: { label: "Not in project budget", cls: "bg-sky-600 text-white" },
    no_budget: { label: "Project has no generated POs", cls: "bg-slate-500 text-white" },
};

const qty = (v: any) => Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });

function parseFlags(raw: any): any[] {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    try {
        const v = JSON.parse(String(raw));
        return Array.isArray(v) ? v : [];
    } catch {
        return [];
    }
}

export function DirectPoApprovalNotice({ info, compact = false }: { info: DirectPoInfo; compact?: boolean }) {
    const st = info.directStatus ? STATUS_TEXT[info.directStatus] : undefined;
    const reason = String(info.directReason ?? "").trim();
    const flagged = parseFlags(info.directFlags).filter((f) => f && f.status && f.status !== "not_in_budget");

    return (
        <div
            className={`rounded-md border-2 border-amber-400 bg-amber-50 text-amber-950 font-normal ${compact ? "mt-1.5 px-2 py-1.5 text-[11px] leading-snug" : "p-4 text-sm"}`}
            onClick={(e) => e.stopPropagation()}
        >
            <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle className={`${compact ? "h-3.5 w-3.5" : "h-5 w-5"} text-amber-600 shrink-0`} />
                <span className={`font-extrabold uppercase tracking-wide text-amber-800 ${compact ? "text-[11px]" : "text-sm"}`}>
                    Direct PO — not generated from BOQ
                </span>
                {st && <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${st.cls}`}>{st.label}</span>}
            </div>

            {!compact && (
                <p className="mt-1 text-amber-900">
                    This PO was created manually and bypasses the generated POs. Check the reason below before approving.
                </p>
            )}

            <div className={compact ? "mt-1" : "mt-2"}>
                <span className="font-semibold">Reason: </span>
                {reason ? (
                    <span className="whitespace-pre-wrap">{reason}</span>
                ) : (
                    <span className="italic text-amber-700">No reason recorded</span>
                )}
            </div>

            {flagged.length > 0 && (
                <ul className={`${compact ? "mt-1" : "mt-2"} space-y-0.5`}>
                    {flagged.slice(0, compact ? 2 : 20).map((f: any, i: number) => (
                        <li key={i}>
                            <span className="font-medium">{f.item}</span>
                            {f.status === "within_budget" ? " — already in budget" : " — exceeds budget"}
                            {`: ordering ${qty(f.requestedQty)}, budget ${qty(f.budgetQty)}, already used ${qty(f.usedQty)}`}
                        </li>
                    ))}
                    {compact && flagged.length > 2 && <li className="opacity-70">+{flagged.length - 2} more item(s)</li>}
                </ul>
            )}
        </div>
    );
}

export default DirectPoApprovalNotice;