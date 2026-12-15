import type { ReactNode } from "react";
import { FileText } from "lucide-react";
import PurchaseOrderDetail from "@/pages/PurchaseOrderDetail";

/**
 * Zoho Books style "Split view" for the Purchase Orders page:
 * compact list of POs on the left, the full PO details on the right (same page, no navigation).
 * Used only when the user switches "Split view" on; the normal table stays the default.
 */
export interface SplitPoItem {
    id: string;
    po_number: string;
    status: string;
    total_amount: string;
    created_at: string;
    vendor_name?: string;
    project_name?: string;
    merged_from?: string | null;
    /** ids of this PO and all its revisions, so the list keeps the right row highlighted */
    groupIds: string[];
    revisionCount: number;
}

interface Props {
    items: SplitPoItem[];
    selectedId: string | null;
    onSelect: (id: string) => void;
    /** re-load the list (a PO was approved / revised in the pane) */
    onChanged: () => void;
    renderStatus: (status: string) => ReactNode;
    showProject: boolean;
}

const money = (v: string) => {
    const n = parseFloat(v || "0");
    return `₹${(Number.isFinite(n) ? n : 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export default function PoSplitView({ items, selectedId, onSelect, onChanged, renderStatus, showProject }: Props) {
    if (items.length === 0) {
        return <div className="text-center py-10 text-muted-foreground">No Annexures found.</div>;
    }
    const activeId = selectedId ?? items[0].id;

    return (
        <div className="grid grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)] gap-4 items-start">
            {/* Left: list */}
            <div className="rounded-md border border-slate-200 overflow-y-auto max-h-[40vh] lg:max-h-[calc(100vh-240px)] bg-white">
                {items.map((it) => {
                    const active = it.groupIds.includes(activeId);
                    return (
                        <button
                            key={it.id}
                            type="button"
                            onClick={() => onSelect(it.id)}
                            className={`w-full text-left px-3 py-2.5 border-b border-slate-100 border-l-4 transition-colors ${active ? "bg-blue-50 border-l-primary" : it.merged_from ? "border-l-purple-400 hover:bg-purple-50/60" : "border-l-transparent hover:bg-slate-50"
                                }`}
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="font-semibold text-sm text-slate-900 truncate">{it.po_number}</div>
                                    <div className="text-xs text-slate-600 truncate">{it.vendor_name || "—"}</div>
                                </div>
                                <div className="text-sm font-medium text-slate-900 whitespace-nowrap">{money(it.total_amount)}</div>
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                                <span className="truncate">
                                    {new Date(it.created_at).toLocaleDateString("en-GB")}
                                    {showProject && it.project_name ? ` · ${it.project_name}` : ""}
                                    {it.revisionCount > 0 ? ` · ${it.revisionCount} revision${it.revisionCount > 1 ? "s" : ""}` : ""}
                                </span>
                                <span className="shrink-0 scale-90 origin-right">{renderStatus(it.status)}</span>
                            </div>
                        </button>
                    );
                })}
            </div>

            {/* Right: details of the selected PO, same page */}
            <div className="rounded-md border border-slate-200 bg-white overflow-auto max-h-[calc(100vh-240px)] min-h-[300px] p-3">
                {activeId ? (
                    <PurchaseOrderDetail key={activeId} poId={activeId} embedded onNavigate={onSelect} onChanged={onChanged} />
                ) : (
                    <div className="flex flex-col items-center justify-center h-full text-muted-foreground py-16">
                        <FileText className="h-8 w-8 mb-2" />
                        Select an annexure to view its details
                    </div>
                )}
            </div>
        </div>
    );
}