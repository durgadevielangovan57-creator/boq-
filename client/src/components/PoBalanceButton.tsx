import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Split } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";

type BalanceItem = {
    key: string; item: string; unit: string | null; originalValue: number;
    usedValue: number; balanceValue: number; otherItems: number; inBalancePos: number; balanceQty: number; rate: number;
};

const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Shown only when the PO has quantity left that can go on another PO. */
export function PoBalanceButton({ poId }: { poId: string }) {
    const [items, setItems] = useState<BalanceItem[]>([]);
    const [qty, setQty] = useState<Record<string, string>>({});
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [, setLocation] = useLocation();
    const { toast } = useToast();

    const load = async () => {
        try {
            const res = await apiFetch(`/api/purchase-orders/${poId}/balance`);
            const data = res.ok ? await res.json() : { items: [] };
            setItems(data.items || []);
            return (data.items || []) as BalanceItem[];
        } catch {
            setItems([]);
            return [];
        }
    };
    useEffect(() => { load(); }, [poId]);

    const openDialog = async () => {
        const fresh = await load();
        setQty(Object.fromEntries(fresh.map((i) => [i.key, String(i.balanceQty)])));
        setOpen(true);
    };

    const total = items.reduce((a, i) => a + (Number(qty[i.key]) || 0) * i.rate, 0);
    const invalid = items.some((i) => Number(qty[i.key]) < 0 || Number(qty[i.key]) > i.balanceQty);

    const create = async () => {
        setSaving(true);
        try {
            const res = await apiFetch(`/api/purchase-orders/${poId}/balance`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ items: items.map((i) => ({ key: i.key, qty: Number(qty[i.key]) || 0 })) }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast({ title: "PO not created", description: data.message, variant: "destructive" });
                return;
            }
            toast({ title: "Success", description: data.message });
            setOpen(false);
            setLocation(`/purchase-orders/${data.newPo.id}`);
        } finally {
            setSaving(false);
        }
    };

    if (items.length === 0 && !open) return null;

    return (
        <>
            <Button variant="outline" size="sm" className="h-9 border-emerald-300 text-emerald-800 hover:bg-emerald-50" onClick={openDialog}>
                <Split className="h-4 w-4 mr-1" /> Create PO from balance
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Create PO from balance</DialogTitle>
                        <DialogDescription>
                            Enter the quantity to order now. Whatever you leave stays as balance. The first PO keeps its amount and is marked Revised.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2">
                        {items.map((i) => (
                            <div key={i.key} className="flex items-center justify-between gap-3 border-b pb-2 text-sm">
                                <div>
                                    <div className="font-medium">{i.item}</div>
                                    <div className="text-xs text-slate-500">
                                        First PO {rupees(i.originalValue)}, on revisions {rupees(i.usedValue)}, on balance POs {rupees(i.inBalancePos)}, newly added items {rupees(i.otherItems)}. Balance {rupees(i.balanceValue)} = {i.balanceQty} {i.unit || ""} @ {rupees(i.rate)}
                                    </div>
                                </div>
                                <Input type="number" min="0" max={i.balanceQty} step="0.01" className="w-24"
                                    value={qty[i.key] ?? ""} onChange={(e) => setQty({ ...qty, [i.key]: e.target.value })} />
                            </div>
                        ))}
                    </div>
                    <DialogFooter className="items-center gap-3">
                        <span className="text-sm font-semibold">New PO amount: {rupees(total)}</span>
                        <Button onClick={create} disabled={saving || invalid || total <= 0}>Create draft PO</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}