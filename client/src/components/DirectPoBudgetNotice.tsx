import { AlertTriangle, Info, ShieldAlert } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";

/**
 * Shown on the "Create Purchase Order" (direct PO) form. Compares the typed items with the
 * project's BOQ budget (the generated POs) and tells the user whether a direct PO is allowed:
 *   - not in budget      -> allowed (info)
 *   - over budget        -> allowed, reason required
 *   - already covered    -> NOT allowed (Admin may override with a reason)
 */
export interface DirectPoItemCheck {
    key: string;
    item: string;
    status: "not_in_budget" | "exceeds_budget" | "within_budget";
    requestedQty: number;
    budgetQty: number;
    usedQty: number;
    remainingQty: number;
    requestedAmount: number;
    budgetAmount: number;
    usedAmount: number;
    remainingAmount: number;
}
export interface DirectPoCheck {
    hasBudget: boolean;
    versionNumber: string | null;
    items: DirectPoItemCheck[];
    overall: "within_budget" | "over_budget" | "not_in_budget" | "no_budget";
    reasonRequired: boolean;
}

const qty = (v: number) => Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const inr = (v: number) =>
    "₹" + Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface Props {
    check: DirectPoCheck | null;
    isAdmin: boolean;
    reason: string;
    onReasonChange: (v: string) => void;
}

export function DirectPoBudgetNotice({ check, isAdmin, reason, onReasonChange }: Props) {
    if (!check || check.items.length === 0) return null;

    const covered = check.items.filter((i) => i.status === "within_budget");
    const over = check.items.filter((i) => i.status === "exceeds_budget");
    const notIn = check.items.filter((i) => i.status === "not_in_budget");

    // Nothing in the budget at all -> plain information only.
    if (check.overall === "no_budget" || check.overall === "not_in_budget") {
        return (
            <div className="flex gap-3 rounded-md border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
                <Info className="h-5 w-5 shrink-0 mt-0.5 text-sky-600" />
                <div>
                    <p className="font-semibold">Direct PO — items not in the project budget</p>
                    <p className="mt-0.5 text-sky-800">
                        {check.overall === "no_budget"
                            ? "This project has no generated POs yet, so there is no BOQ budget to compare with."
                            : "None of these items are in this project's generated POs, so a direct PO is allowed."}
                    </p>
                    <div className="mt-3">
                        <label className="block text-xs font-semibold mb-1">
                            Reason for raising this direct PO <span className="text-red-600">*</span>
                        </label>
                        <Textarea
                            value={reason}
                            onChange={(e) => onReasonChange(e.target.value)}
                            placeholder="e.g. New material requested by site, not part of the BOQ…"
                            className="min-h-[70px] bg-white text-slate-900"
                        />
                    </div>
                </div>
            </div>
        );
    }

    const blocked = check.overall === "within_budget";
    const tone = blocked
        ? { box: "border-red-300 bg-red-50 text-red-900", icon: "text-red-600", sub: "text-red-800" }
        : { box: "border-amber-300 bg-amber-50 text-amber-900", icon: "text-amber-600", sub: "text-amber-800" };
    const Icon = blocked ? ShieldAlert : AlertTriangle;

    return (
        <div className={`rounded-md border-2 p-4 text-sm ${tone.box}`}>
            <div className="flex gap-3">
                <Icon className={`h-5 w-5 shrink-0 mt-0.5 ${tone.icon}`} />
                <div className="flex-1 min-w-0">
                    <p className="font-semibold">
                        {blocked
                            ? isAdmin
                                ? "These items are already covered by the generated POs"
                                : "A direct PO is not allowed for these items"
                            : "Some items exceed the project budget"}
                        {check.versionNumber ? <span className="font-normal"> (BOQ V{check.versionNumber})</span> : null}
                    </p>
                    <p className={`mt-0.5 ${tone.sub}`}>
                        {blocked
                            ? isAdmin
                                ? "A direct PO should only be raised for materials that are not in the budget or that exceed it. As Admin you can still continue, but you must give a reason."
                                : "Direct POs are only for materials that are not in the project budget or that exceed it. Use the generated PO for the items below, or remove them from this PO."
                            : "Direct POs for items that exceed the budget need a reason. The Admin will see it when approving."}
                    </p>

                    <ul className="mt-3 space-y-1">
                        {covered.map((i) => (
                            <li key={i.key} className="flex flex-wrap items-center gap-x-2">
                                <span className="font-medium">{i.item}</span>
                                <span className="rounded bg-red-100 px-1.5 py-0.5 text-[11px] font-semibold text-red-700">Already in budget</span>
                                <span className="text-xs">
                                    ordering {qty(i.requestedQty)}, budget has {qty(Math.max(0, i.remainingQty))} left of {qty(i.budgetQty)}
                                </span>
                            </li>
                        ))}
                        {over.map((i) => (
                            <li key={i.key} className="flex flex-wrap items-center gap-x-2">
                                <span className="font-medium">{i.item}</span>
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">Exceeds budget</span>
                                <span className="text-xs">
                                    ordering {qty(i.requestedQty)} ({inr(i.requestedAmount)}), only {qty(Math.max(0, i.remainingQty))} ({inr(Math.max(0, i.remainingAmount))}) left
                                </span>
                            </li>
                        ))}
                        {notIn.length > 0 && (
                            <li className="text-xs opacity-80">
                                {notIn.length} other item(s) are not in the budget: {notIn.map((i) => i.item).join(", ")}
                            </li>
                        )}
                    </ul>

                    {(!blocked || isAdmin) && (
                        <div className="mt-3">
                            <label className="block text-xs font-semibold mb-1">
                                Reason for raising this direct PO <span className="text-red-600">*</span>
                            </label>
                            <Textarea
                                value={reason}
                                onChange={(e) => onReasonChange(e.target.value)}
                                placeholder="e.g. Extra quantity needed on site because of a design change…"
                                className="min-h-[70px] bg-white text-slate-900"
                            />
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

export default DirectPoBudgetNotice;