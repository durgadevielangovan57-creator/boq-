import { useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getJSON } from "@/lib/api";

/**
 * NEW, self-contained, VIEW-ONLY feature for Generate BOM.
 * Compact blinking icon. It looks only at the materials used in the BOM that is
 * currently open and, if any of them has a rate older than 90 days, shows a
 * count and lists them in a dialog. No edit / confirm actions here.
 * Uses only the EXISTING GET /api/material-prices/validity (no server change);
 * the BOM filtering is done here in the browser.
 */

interface Row {
    id: string;
    name: string;
    code: string | null;
    rate: string | number | null;
    unit: string | null;
    shop_name: string | null;
    last_updated: string;
    days_old: number;
}

// Collect every `material_id` found anywhere inside the items' saved data
// (top level and step11 lines), plus step11 line ids used as material refs.
function collectMaterialIds(items: { table_data?: any }[]): string[] {
    const ids = new Set<string>();
    const walk = (node: any, depth = 0) => {
        if (!node || depth > 6) return;
        if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
        if (typeof node !== "object") return;
        for (const [k, v] of Object.entries(node)) {
            if (k === "material_id" && (typeof v === "string" || typeof v === "number") && String(v)) ids.add(String(v));
            else if (v && typeof v === "object") walk(v, depth + 1);
        }
        if (Array.isArray((node as any).step11_items)) {
            (node as any).step11_items.forEach((l: any) => { if (l?.id && !l?.material_id) ids.add(String(l.id)); });
        }
    };
    for (const it of items || []) {
        let td = it?.table_data;
        if (typeof td === "string") { try { td = JSON.parse(td); } catch { td = null; } }
        walk(td);
    }
    return Array.from(ids);
}

const inr = (v: string | number | null | undefined) => {
    const n = Number(v);
    if (v === null || v === undefined || v === "" || Number.isNaN(n)) return "—";
    return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

// All expired materials from the existing endpoint, fetched in pages of 200 and
// cached briefly so switching BOMs does not refetch every time.
let expiredCache: { at: number; rows: Row[] } | null = null;
async function fetchAllExpired(): Promise<Row[]> {
    if (expiredCache && Date.now() - expiredCache.at < 60_000) return expiredCache.rows;
    const url = (offset: number) => `/api/material-prices/validity?status=expired&sort=oldest&limit=200&offset=${offset}`;
    const first: any = await getJSON(url(0));
    const total = Number(first?.total) || 0;
    let rows: Row[] = Array.isArray(first?.items) ? first.items : [];
    const offsets: number[] = [];
    for (let o = 200; o < total; o += 200) offsets.push(o);
    const rest = await Promise.all(offsets.map((o) => getJSON(url(o)) as Promise<any>));
    rest.forEach((d) => { if (Array.isArray(d?.items)) rows = rows.concat(d.items); });
    expiredCache = { at: Date.now(), rows };
    return rows;
}

export function ExpiredPriceMaterialsButton({ boqItems }: { boqItems: { table_data?: any }[] }) {
    const ids = useMemo(() => collectMaterialIds(boqItems), [boqItems]);
    const idsKey = useMemo(() => [...ids].sort().join(","), [ids]);
    const [rows, setRows] = useState<Row[]>([]);
    const [loading, setLoading] = useState(false);
    const [open, setOpen] = useState(false);

    useEffect(() => {
        if (ids.length === 0) { setRows([]); return; }
        let cancelled = false;
        setLoading(true);
        (async () => {
            try {
                const all = await fetchAllExpired();
                const wanted = new Set(ids);
                if (!cancelled) setRows(all.filter((r) => wanted.has(String(r.id))));
            } catch {
                if (!cancelled) setRows([]);
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [idsKey]);

    if (rows.length === 0) return null;

    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                title={`${rows.length} material(s) in this BOM have old pricing (90+ days)`}
                aria-label="Old pricing materials in this BOM"
                className="relative flex items-center justify-center h-9 w-9 rounded-xl border border-red-300 bg-red-50 text-red-600 hover:bg-red-100 animate-pulse"
            >
                <AlertTriangle className="h-4 w-4" />
                <span className="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 rounded-full bg-red-600 text-white text-[9px] font-bold flex items-center justify-center px-1">{rows.length}</span>
            </button>

            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Old pricing in this BOM</DialogTitle>
                        <DialogDescription>
                            These materials used in this BOM have not had a rate update or confirmation for more than 90 days.
                        </DialogDescription>
                    </DialogHeader>
                    {loading ? (
                        <div className="py-8 flex justify-center"><Loader2 className="h-5 w-5 animate-spin" /></div>
                    ) : (
                        <div className="overflow-x-auto border rounded-md">
                            <table className="w-full text-sm">
                                <thead className="bg-muted/50 text-xs text-muted-foreground">
                                    <tr>
                                        <th className="text-left p-2">Material</th>
                                        <th className="text-left p-2">Shop</th>
                                        <th className="text-right p-2">Rate</th>
                                        <th className="text-left p-2">Last updated</th>
                                        <th className="text-left p-2">Age</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((r) => (
                                        <tr key={r.id} className="border-t bg-red-50/40 align-top">
                                            <td className="p-2">
                                                <div className="font-medium">{r.name}</div>
                                                {r.code && <div className="text-xs text-muted-foreground">{r.code}</div>}
                                            </td>
                                            <td className="p-2">{r.shop_name || "—"}</td>
                                            <td className="p-2 text-right whitespace-nowrap">{inr(r.rate)}{r.unit ? ` / ${r.unit}` : ""}</td>
                                            <td className="p-2 whitespace-nowrap">{Number.isNaN(new Date(r.last_updated).getTime()) ? "—" : format(new Date(r.last_updated), "dd MMM yyyy")}</td>
                                            <td className="p-2"><Badge className="bg-red-100 text-red-800 border border-red-300 hover:bg-red-100">{r.days_old} days</Badge></td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}