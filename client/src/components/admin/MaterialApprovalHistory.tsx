import { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { Badge } from '@/components/ui/badge';
import apiFetch from '@/lib/api';

interface ApprovalHistory {
    origin: 'submission' | 'direct' | 'unknown';
    linkedBy: 'recorded' | 'inferred' | 'none';
    approvalStatus: 'approved' | 'rejected' | 'pending';
    submittedBy: string | null;
    submittedAt: string | null;
    approvedBy: string | null;
    approvedAt: string | null;
}

const NOT_RECORDED = <span className="text-slate-400 font-normal">Not recorded</span>;

const fmt = (d: string | null) => {
    if (!d) return NOT_RECORDED;
    const dt = new Date(d);
    return isNaN(dt.getTime()) ? NOT_RECORDED : format(dt, 'dd MMM yyyy, HH:mm');
};

/**
 * Read-only: who submitted a material, who approved it and when.
 * Data comes from GET /api/materials/:id/approval-history. Anything that was
 * never stored (e.g. approvals made before tracking existed) is shown as
 * "Not recorded" rather than guessed.
 */
export function MaterialApprovalHistory({ materialId }: { materialId: string | number }) {
    const [data, setData] = useState<ApprovalHistory | null>(null);
    const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

    useEffect(() => {
        let cancelled = false;
        setState('loading');
        setData(null);
        (async () => {
            try {
                const res = await apiFetch(`/api/materials/${encodeURIComponent(String(materialId))}/approval-history`);
                if (!res.ok) throw new Error('failed');
                const json = await res.json();
                if (!cancelled) { setData(json); setState('ready'); }
            } catch {
                if (!cancelled) setState('error');
            }
        })();
        return () => { cancelled = true; };
    }, [materialId]);

    if (state === 'loading') return <p className="text-sm text-slate-400">Loading approval history…</p>;
    if (state === 'error' || !data) return <p className="text-sm text-slate-400">Approval history is unavailable.</p>;

    const statusClass =
        data.approvalStatus === 'approved' ? 'bg-green-100 text-green-700 hover:bg-green-100'
            : data.approvalStatus === 'rejected' ? 'bg-red-100 text-red-700 hover:bg-red-100'
                : 'bg-amber-100 text-amber-700 hover:bg-amber-100';
    const label = (t: string) => <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1">{t}</p>;
    const value = (v: string | null) => <p className="text-sm font-medium text-slate-800">{v || NOT_RECORDED}</p>;
    const direct = data.origin === 'direct';

    return (
        <div className="space-y-3" data-testid="material-approval-history">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
                <div>{label(direct ? 'Created By' : 'Submitted By')}{value(data.submittedBy)}</div>
                <div>{label(direct ? 'Created At' : 'Submitted At')}<p className="text-sm font-medium text-slate-800">{fmt(data.submittedAt)}</p></div>
                <div>{label('Approved By')}{value(data.approvedBy)}</div>
                <div>{label('Approved At')}<p className="text-sm font-medium text-slate-800">{fmt(data.approvedAt)}</p></div>
            </div>
            <div className="flex items-center gap-3">
                <Badge className={`${statusClass} border-none shadow-none capitalize`}>{data.approvalStatus}</Badge>
                {data.linkedBy === 'inferred' && (
                    <span className="text-[11px] text-slate-400">Submission matched by template, shop and rate (older record).</span>
                )}
                {data.origin === 'unknown' && (
                    <span className="text-[11px] text-slate-400">Submitter and approver were not captured for this material.</span>
                )}
            </div>
        </div>
    );
}