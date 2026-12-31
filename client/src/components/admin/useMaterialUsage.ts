import { ceilQty } from "@shared/ceilQty";
import { useEffect, useState } from 'react';
import apiFetch from '@/lib/api';
import { computeBoq } from '@/lib/boqCalc';

export interface UsageRow {
    id: string; name: string; project: string; section: string;
    qty: number; unit: string; date: string | null; status: string;
}

/** One row per BOM/BOQ line that uses the material, with the same quantity formula as the BOM screen. */
function toRows(item: any, materialId: string): UsageRow[] {
    let td = item.table_data;
    if (typeof td === 'string') { try { td = JSON.parse(td); } catch { return []; } }
    if (!td) return [];

    const uses = (l: any) => [l?.material_id, l?.materialId, l?.id].some((v) => String(v ?? '') === materialId);
    const step11: any[] = Array.isArray(td.step11_items) ? td.step11_items : [];
    const isEngine = !!td.materialLines && td.targetRequiredQty !== undefined;
    const found: { qty: number; unit: string }[] = [];

    if (isEngine) {
        const raw = td.targetRequiredQty;
        const target = raw === null || raw === '' || isNaN(Number(raw)) ? 1 : Math.max(0, Number(raw));
        const { computed } = computeBoq(
            td.configBasis || { requiredUnitType: 'Sqft', baseRequiredQty: 1, wastagePctDefault: 0 },
            td.materialLines,
            target,
        );
        computed.forEach((line: any) => {
            if (!uses(line)) return;
            const lumpSum = String(line.unit || '').toLowerCase() === 'ls';
            const required = lumpSum ? 1 : Number((Number(line.perUnitQty) * target).toFixed(2));
            const qty = target === 0 ? 0
                : (line.freezeAndEdit || line.freeze_and_edit) ? line.roundOffQty
                    : lumpSum ? 1 : line.applyRounding !== false ? ceilQty(required) : required;
            found.push({ qty: Number(qty) || 0, unit: line.unit || '' });
        });
    }
    step11.forEach((l) => {
        // In calculated products only manually added lines are extra to materialLines.
        if (!uses(l) || (isEngine && (!l.manual || td.materialLines.some(uses)))) return;
        found.push({ qty: Number(l.qtyPerSqf ?? l.qty ?? 0) || 0, unit: l.unit || '' });
    });

    const product = td.product_name || '';
    return found.map((f, i) => ({
        id: `${item.id}-${i}`,
        name: `V${item.version_number}${product ? ` - ${product}` : ''}`,
        project: item.project_name || '-',
        section: td.category_name || td.category || '-',
        qty: f.qty,
        unit: f.unit,
        date: item.created_at,
        status: String(item.status || 'draft').replace(/_/g, ' '),
    }));
}

export function useMaterialUsage(materialId?: string) {
    const [state, setState] = useState({ bom: [] as UsageRow[], boq: [] as UsageRow[], loading: false, error: false });

    useEffect(() => {
        let cancelled = false;
        setState({ bom: [], boq: [], loading: !!materialId, error: false });
        if (!materialId) return;
        apiFetch(`/api/materials/${materialId}/usage`)
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error('usage failed'))))
            .then((d) => {
                if (cancelled) return;
                const rows = (type: string) => (d.usage || [])
                    .filter((i: any) => (i.type || 'bom') === type)
                    .flatMap((i: any) => toRows(i, String(materialId)));
                setState({ bom: rows('bom'), boq: rows('boq'), loading: false, error: false });
            })
            .catch(() => { if (!cancelled) setState({ bom: [], boq: [], loading: false, error: true }); });
        return () => { cancelled = true; };
    }, [materialId]);

    return state;
}