import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Loader2, Trash2, PlusCircle, FilePlus2 } from "lucide-react";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

type Row = {
    key: string;
    materialId: string | null;
    item: string;
    description: string | null;
    unit: string | null;
    hsnCode: string | null;
    sacCode: string | null;
    qty: string;
    rate: string;
    gst: string;
};

interface Props {
    open: boolean;
    onClose: () => void;
    po: { id: string; po_number: string; project_id: string };
    /** Called after the items were saved (and the Zoho push attempted) so the page can reload. */
    onDone: () => void;
}

/**
 * For an approved PO that is already in Zoho Books. Two ways to order more:
 *  1. Add to THIS PO  - the new lines are appended; existing lines are never changed.
 *  2. Separate PO     - opens "Create Purchase Order" (a brand-new PO number); this PO is untouched.
 */
export function AddItemsToSyncedPoDialog({ open, onClose, po, onDone }: Props) {
    const { toast } = useToast();
    const [, setLocation] = useLocation();
    const [mode, setMode] = useState<"choose" | "append">("choose");
    const [materials, setMaterials] = useState<any[]>([]);
    const [loadingMaterials, setLoadingMaterials] = useState(false);
    const [search, setSearch] = useState("");
    const [rows, setRows] = useState<Row[]>([]);
    const [reason, setReason] = useState("");
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (open) {
            setMode("choose");
            setRows([]);
            setReason("");
            setSearch("");
        }
    }, [open]);

    useEffect(() => {
        if (!open || mode !== "append" || materials.length > 0) return;
        setLoadingMaterials(true);
        apiFetch("/api/materials")
            .then((r) => (r.ok ? r.json() : { materials: [] }))
            .then((d) => setMaterials(d.materials || []))
            .catch(() => toast({ title: "Error", description: "Unable to load materials.", variant: "destructive" }))
            .finally(() => setLoadingMaterials(false));
    }, [open, mode]); // eslint-disable-line react-hooks/exhaustive-deps

    const matches = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return [];
        return materials
            .filter((m) => String(m.name || m.item || m.material_name || "").toLowerCase().includes(q))
            .slice(0, 30);
    }, [materials, search]);

    const addMaterial = (m: any) => {
        const rate = parseFloat(m.rate || m.price || m.supplyRate || "0") || 0;
        setRows((prev) => [
            ...prev,
            {
                key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
                materialId: m.id ? String(m.id) : null,
                item: m.name || m.item || m.material_name || "Material",
                description: m.description || m.technicalSpecification || m.technicalspecification || null,
                unit: m.unit || null,
                hsnCode: m.hsn_code || m.hsnCode || null,
                sacCode: m.sac_code || m.sacCode || null,
                qty: "1",
                rate: String(rate),
                gst: "18",
            },
        ]);
        setSearch("");
    };

    const update = (key: string, patch: Partial<Row>) =>
        setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

    const submit = async () => {
        if (rows.length === 0) {
            toast({ title: "Add an item", description: "Search and pick at least one material.", variant: "destructive" });
            return;
        }
        for (const r of rows) {
            if (!(parseFloat(r.qty) > 0)) {
                toast({ title: "Check quantity", description: `Quantity of ${r.item} must be greater than 0.`, variant: "destructive" });
                return;
            }
        }
        if (!reason.trim()) {
            toast({ title: "Reason required", description: "Please enter why these items are being added.", variant: "destructive" });
            return;
        }
        setSaving(true);
        try {
            const res = await apiFetch(`/api/purchase-orders/${po.id}/add-items`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    reason: reason.trim(),
                    items: rows.map((r) => ({
                        materialId: r.materialId,
                        item: r.item,
                        description: r.description,
                        unit: r.unit || "Nos",
                        hsnCode: r.hsnCode,
                        sacCode: r.sacCode,
                        qty: parseFloat(r.qty) || 0,
                        rate: parseFloat(r.rate) || 0,
                        gstPercentage: parseFloat(r.gst) || 0,
                    })),
                }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast({ title: "Items not added", description: data.message || "Failed to add items.", variant: "destructive" });
                return;
            }
            // Push ONLY the new lines to the existing Zoho PO (existing Zoho lines are re-sent unchanged).
            const syncRes = await apiFetch(`/api/zoho-books/purchase-orders/${po.id}/sync-new-items`, { method: "POST" });
            const syncData = await syncRes.json().catch(() => ({}));
            if (syncRes.ok) {
                toast({ title: "Added and synced", description: `New items were added to ${po.po_number} in Zoho Books. Existing lines were not changed.` });
            } else {
                toast({
                    title: "Saved here, not yet in Zoho Books",
                    description: (syncData.message || "The Zoho update failed.") + " The items are saved on this PO; use \u201cSync new items\u201d to retry.",
                    variant: "destructive",
                });
            }
            onClose();
            onDone();
        } catch (err: any) {
            toast({ title: "Error", description: err?.message || "Failed to add items.", variant: "destructive" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>Need more items for {po.po_number}?</DialogTitle>
                    <DialogDescription>
                        Choose how to order them. Either way, the items already on this PO are never changed.
                    </DialogDescription>
                </DialogHeader>

                {mode === "choose" && (
                    <div className="grid gap-3 sm:grid-cols-2">
                        <button
                            type="button"
                            className="rounded-lg border p-4 text-left hover:bg-slate-50"
                            onClick={() => setMode("append")}
                        >
                            <PlusCircle className="h-5 w-5 mb-2 text-blue-600" />
                            <p className="font-semibold text-sm">Add to this PO</p>
                            <p className="text-xs text-muted-foreground mt-1">
                                New lines are added to the same PO and the same Zoho Books PO. Extra quantity of a material already here
                                becomes its own new line.
                            </p>
                        </button>
                        <button
                            type="button"
                            className="rounded-lg border p-4 text-left hover:bg-slate-50"
                            onClick={() => setLocation(`/purchase-orders/create?projectId=${encodeURIComponent(po.project_id)}`)}
                        >
                            <FilePlus2 className="h-5 w-5 mb-2 text-emerald-600" />
                            <p className="font-semibold text-sm">Create a separate PO</p>
                            <p className="text-xs text-muted-foreground mt-1">
                                Opens a new Purchase Order with its own number for this project. This PO is not touched.
                            </p>
                        </button>
                    </div>
                )}

                {mode === "append" && (
                    <div className="space-y-3">
                        <div>
                            <Label className="text-xs">Search material to add</Label>
                            <Input
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder={loadingMaterials ? "Loading materials..." : "Type a material name"}
                                disabled={loadingMaterials}
                            />
                            {matches.length > 0 && (
                                <ScrollArea className="mt-1 max-h-44 rounded border">
                                    {matches.map((m) => (
                                        <button
                                            key={m.id || m.name}
                                            type="button"
                                            className="block w-full px-3 py-1.5 text-left text-sm hover:bg-slate-100"
                                            onClick={() => addMaterial(m)}
                                        >
                                            {m.name || m.item || m.material_name}
                                        </button>
                                    ))}
                                </ScrollArea>
                            )}
                        </div>

                        {rows.length > 0 && (
                            <div className="space-y-2">
                                {rows.map((r) => (
                                    <div key={r.key} className="grid grid-cols-12 items-end gap-2 rounded border p-2">
                                        <div className="col-span-12 sm:col-span-5 text-sm font-medium break-words">{r.item}</div>
                                        <div className="col-span-4 sm:col-span-2">
                                            <Label className="text-[10px]">Qty{r.unit ? ` (${r.unit})` : ""}</Label>
                                            <Input type="number" min="0" value={r.qty} onChange={(e) => update(r.key, { qty: e.target.value })} />
                                        </div>
                                        <div className="col-span-4 sm:col-span-2">
                                            <Label className="text-[10px]">Rate</Label>
                                            <Input type="number" min="0" value={r.rate} onChange={(e) => update(r.key, { rate: e.target.value })} />
                                        </div>
                                        <div className="col-span-3 sm:col-span-2">
                                            <Label className="text-[10px]">GST %</Label>
                                            <Input type="number" min="0" value={r.gst} onChange={(e) => update(r.key, { gst: e.target.value })} />
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className="col-span-1 h-9 w-9"
                                            onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                                            aria-label="Remove"
                                        >
                                            <Trash2 className="h-4 w-4 text-red-600" />
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        )}

                        <div>
                            <Label className="text-xs">Reason for adding</Label>
                            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why are these items being added?" rows={2} />
                        </div>
                    </div>
                )}

                <DialogFooter>
                    {mode === "append" && (
                        <Button variant="outline" onClick={() => setMode("choose")} disabled={saving}>Back</Button>
                    )}
                    <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                    {mode === "append" && (
                        <Button onClick={submit} disabled={saving} className="bg-blue-600 hover:bg-blue-700 text-white">
                            {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                            Add & sync to Zoho Books
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}