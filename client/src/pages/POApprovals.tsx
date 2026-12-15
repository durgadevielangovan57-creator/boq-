import { Can } from "@/lib/access";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { Layout } from "@/components/layout/Layout";
import {
    Card,
    CardContent,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
    DialogFooter
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Search as SearchIcon, X as ClearIcon } from "lucide-react";
import {
    CheckCircle2,
    XCircle,
    Loader2,
    Eye,
    Building2,
    Truck,
    Clock,
    User,
} from "lucide-react";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth-context";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PoApprovalChanges, fetchPoChanges, type PoChangeData } from "@/components/PoChangeLog";
import { DirectPoApprovalNotice } from "@/components/DirectPoApprovalNotice";

interface ApprovalItem {
    id: string;
    type: 'Annexure' | 'Request';
    po_number: string;
    project_name: string;
    vendor_name: string;
    total_amount: string;
    created_at: string;
    status: string;
    source?: string; // 'manual' = direct "Create Purchase Order" PO
    directReason?: string | null;
    directStatus?: string | null;
    directFlags?: any;
}

export default function POApprovals() {
    const [, setLocation] = useLocation();
    const { toast } = useToast();
    const { user } = useAuth();
    const isAdmin = user?.role === "admin";
    const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [initialLoaded, setInitialLoaded] = useState(false);
    const requestSeq = useRef(0);
    const [showApprovalDialog, setShowApprovalDialog] = useState(false);
    const [selectedItem, setSelectedItem] = useState<ApprovalItem | null>(null);
    const [approvalAction, setApprovalAction] = useState<"approve" | "reject">("approve");
    const [comment, setComment] = useState("");
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [statusFilter, setStatusFilter] = useState<string>("pending_approval");
    // Approve: no reason dialog. If the PO has changes the admin reviews them and
    // presses OK; if it has none it is approved straight away.
    const [confirmItem, setConfirmItem] = useState<ApprovalItem | null>(null);
    const [confirmChanges, setConfirmChanges] = useState<PoChangeData | null>(null);
    const [checkingId, setCheckingId] = useState<string | null>(null);

    useEffect(() => {
        fetchApprovals();
    }, [statusFilter]);

    const fetchApprovals = async () => {
        const seq = ++requestSeq.current;
        const wanted = statusFilter; // pending_approval | approved | rejected
        try {
            setLoading(true);
            const [poData, reqData] = await Promise.all([
                apiFetch(`/api/purchase-orders?status=${wanted}`).then(r => r.ok ? r.json() : { purchaseOrders: [] }),
                apiFetch(`/api/po-requests?status=${wanted}`).then(r => r.ok ? r.json() : { poRequests: [] })
            ]);
            if (seq !== requestSeq.current) return; // a newer filter change superseded this request

            const mappedPos = (poData.purchaseOrders || []).map((po: any) => ({
                id: po.id,
                type: 'Annexure',
                po_number: po.po_number,
                project_name: po.project_name || "N/A",
                vendor_name: po.vendor_name || "N/A",
                total_amount: po.total_amount,
                created_at: po.created_at,
                status: po.status,
                source: po.source,
                directReason: po.direct_po_reason,
                directStatus: po.direct_po_budget_status,
                directFlags: po.direct_po_flags
            }));

            const mappedReqs = (reqData.poRequests || []).map((req: any) => ({
                id: req.id,
                type: 'Request',
                po_number: `Anx-${req.id.slice(0, 4).toUpperCase()}-${req.id.slice(4, 8).toUpperCase()}`,
                project_name: req.project_name || "N/A",
                vendor_name: req.requester_name || "N/A",
                total_amount: "0.00",
                created_at: req.created_at,
                status: req.status
            }));

            const combined = [...mappedPos, ...mappedReqs].sort((a, b) =>
                new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
            );

            setApprovals(combined);
        } catch (error) {
            toast({
                title: "Error",
                description: "Failed to load pending approvals.",
                variant: "destructive",
            });
        } finally {
            if (seq === requestSeq.current) {
                setLoading(false);
                setInitialLoaded(true);
            }
        }
    };

    const handleApproval = async () => {
        if (!selectedItem) return;
        setIsSubmitting(true);
        try {
            const isRequest = selectedItem.type === 'Request';
            const endpoint = isRequest
                ? `/api/po-requests/${selectedItem.id}/status`
                : `/api/purchase-orders/${selectedItem.id}/approve`;

            const method = isRequest ? "PATCH" : "POST";
            const body = isRequest
                ? { status: approvalAction === "approve" ? "approved" : "rejected" }
                : { approve: approvalAction === "approve", comment };

            const res = await apiFetch(endpoint, {
                method,
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });

            if (res.ok) {
                toast({
                    title: approvalAction === "approve" ? "Approved" : "Rejected",
                    description: `${selectedItem.type} ${selectedItem.po_number} has been ${approvalAction === "approve" ? "approved" : "rejected"}.`,
                });
                setShowApprovalDialog(false);
                setComment("");
                fetchApprovals();
            } else {
                const err = await res.json().catch(() => ({}));
                toast({ title: "Error", description: err.message || "Failed to process approval", variant: "destructive" });
            }
        } catch (error) {
            toast({ title: "Error", description: "Failed to process approval", variant: "destructive" });
        } finally {
            setIsSubmitting(false);
        }
    };

    // ── Bulk select + approve / reject (uses the same endpoints as the single buttons) ──
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [bulkMode, setBulkMode] = useState<null | "approve" | "reject">(null);
    const [bulkComment, setBulkComment] = useState("");
    const [bulkRunning, setBulkRunning] = useState(false);
    useEffect(() => { setSelectedIds([]); }, [statusFilter]);

    const canAct = (i: ApprovalItem) =>
        (i.status === "pending_approval" || i.status === "pending") && !(i.source === "manual" && !isAdmin);
    const selectedItems = approvals.filter((i) => selectedIds.includes(i.id) && canAct(i));
    const toggleOne = (id: string, on: boolean) =>
        setSelectedIds((prev) => (on ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));

    const runBulk = async (action: "approve" | "reject") => {
        const items = selectedItems;
        if (!items.length) return;
        setBulkRunning(true);
        let ok = 0;
        const failed: string[] = [];
        try {
            for (let i = 0; i < items.length; i += 3) {
                await Promise.all(items.slice(i, i + 3).map(async (it) => {
                    try {
                        const isRequest = it.type === "Request";
                        const res = await apiFetch(
                            isRequest ? `/api/po-requests/${it.id}/status` : `/api/purchase-orders/${it.id}/approve`,
                            {
                                method: isRequest ? "PATCH" : "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify(
                                    isRequest
                                        ? { status: action === "approve" ? "approved" : "rejected" }
                                        : { approve: action === "approve", comment: action === "reject" ? bulkComment.trim() : undefined }
                                ),
                            }
                        );
                        if (res.ok) ok++; else failed.push(it.po_number);
                    } catch { failed.push(it.po_number); }
                }));
            }
            toast(failed.length
                ? { title: `${ok} ${action === "approve" ? "approved" : "rejected"}, ${failed.length} failed`, description: `Failed: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? "..." : ""}`, variant: "destructive" }
                : { title: action === "approve" ? "Approved" : "Rejected", description: `${ok} item(s) ${action === "approve" ? "approved" : "rejected"}.` });
            setBulkMode(null);
            setBulkComment("");
            setSelectedIds([]);
            fetchApprovals();
        } finally {
            setBulkRunning(false);
        }
    };

    const approveNow = async (item: ApprovalItem) => {
        setIsSubmitting(true);
        try {
            const isRequest = item.type === 'Request';
            const res = await apiFetch(
                isRequest ? `/api/po-requests/${item.id}/status` : `/api/purchase-orders/${item.id}/approve`,
                {
                    method: isRequest ? "PATCH" : "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(isRequest ? { status: "approved" } : { approve: true }),
                }
            );
            if (res.ok) {
                toast({ title: "Approved", description: `${item.type} ${item.po_number} has been approved.` });
                setConfirmItem(null);
                fetchApprovals();
            } else {
                const err = await res.json().catch(() => ({}));
                toast({ title: "Error", description: err.message || "Failed to process approval", variant: "destructive" });
            }
        } catch (error) {
            toast({ title: "Error", description: "Failed to process approval", variant: "destructive" });
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleApproveClick = async (item: ApprovalItem) => {
        if (item.type === 'Request') { await approveNow(item); return; }
        setCheckingId(item.id);
        try {
            const data = await fetchPoChanges(item.id);
            // A direct PO is never approved without the Admin seeing its reason / budget flags.
            if (data.has || item.source === 'manual') {
                setConfirmChanges(data);
                setConfirmItem(item);
            } else {
                await approveNow(item);
            }
        } finally {
            setCheckingId(null);
        }
    };

    const filteredApprovals = approvals.filter(item => {
        if (statusFilter === "pending_approval") return item.status === "pending_approval" || item.status === "pending";
        if (statusFilter === "approved") return item.status === "approved";
        if (statusFilter === "rejected") return item.status === "rejected";
        return true;
    });

    // ── Search: one pre-lowercased text per row, built once per data load; every
    // typed word must match somewhere (PO no., project, vendor, amount, date, type). ──
    const [search, setSearch] = useState("");
    const [debouncedSearch, setDebouncedSearch] = useState("");
    useEffect(() => {
        const h = setTimeout(() => setDebouncedSearch(search), 150);
        return () => clearTimeout(h);
    }, [search]);

    const haystacks = useMemo(() => {
        const m = new Map<string, string>();
        approvals.forEach((i) => {
            const amt = Number(i.total_amount);
            const d = new Date(i.created_at);
            m.set(i.id, [
                i.po_number, i.project_name, i.vendor_name,
                i.type === "Request" ? "request req" : "annexure",
                i.source === "manual" ? "direct po manual" : "",
                i.status,
                isFinite(amt) && i.type === "Annexure" ? `${amt} ${amt.toFixed(2)}` : "",
                isNaN(d.getTime()) ? "" : `${d.toLocaleDateString()} ${d.toLocaleDateString("en-GB")} ${d.toISOString().slice(0, 10)}`,
            ].join(" ").toLowerCase());
        });
        return m;
    }, [approvals]);

    const tokens = useMemo(
        () => debouncedSearch.toLowerCase().split(/\s+/).filter(Boolean).map((tk) => (/^[\d,.]+$/.test(tk) ? tk.replace(/,/g, "") : tk)),
        [debouncedSearch]
    );
    const searched = useMemo(
        () => (tokens.length ? filteredApprovals.filter((i) => { const h = haystacks.get(i.id) || ""; return tokens.every((tk) => h.includes(tk)); }) : filteredApprovals),
        [filteredApprovals, haystacks, tokens]
    );

    const PAGE_SIZE = 25;
    const [page, setPage] = useState(1);
    useEffect(() => { setPage(1); }, [statusFilter, debouncedSearch]);
    const totalPages = Math.max(1, Math.ceil(searched.length / PAGE_SIZE));
    const pageItems = searched.slice((Math.min(page, totalPages) - 1) * PAGE_SIZE, Math.min(page, totalPages) * PAGE_SIZE);
    const actionableVisible = searched.filter(canAct);

    if (loading && !initialLoaded) {
        return (
            <Layout>
                <div className="flex flex-col items-center justify-center min-h-[60vh]">
                    <Loader2 className="h-10 w-10 animate-spin text-primary mb-4" />
                    <p className="text-muted-foreground">Loading pending approvals...</p>
                </div>
            </Layout>
        );
    }

    return (
        <Layout>
            <div className="space-y-6">
                <div>
                    <h1 className="text-3xl font-bold tracking-tight">Annexure Approvals</h1>
                    <p className="text-muted-foreground">Review and act on Annexures awaiting approval.</p>
                </div>
                <div className="flex items-center gap-4 mb-2">
                    <span className="font-medium">Filter:</span>
                    <Select value={statusFilter} onValueChange={setStatusFilter}>
                        <SelectTrigger className="w-[180px]">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="pending_approval">Pending</SelectItem>
                            <SelectItem value="approved">Approved</SelectItem>
                            <SelectItem value="rejected">Rejected</SelectItem>
                        </SelectContent>
                    </Select>
                    <div className="relative flex-1 max-w-lg">
                        <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                        <Input
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }}
                            placeholder="Search PO no., project, vendor, amount, date..."
                            className="pl-9 pr-9 h-10"
                            aria-label="Search approvals"
                        />
                        {search && (
                            <button type="button" onClick={() => setSearch("")} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700" aria-label="Clear search">
                                <ClearIcon className="h-4 w-4" />
                            </button>
                        )}
                    </div>
                    {tokens.length > 0 && !loading && (
                        <span className="text-xs text-muted-foreground whitespace-nowrap">{searched.length} of {filteredApprovals.length}</span>
                    )}
                </div>
                {statusFilter === "pending_approval" && selectedIds.length > 0 && (
                    <div className="flex items-center gap-3 bg-white border border-slate-200 rounded-lg px-4 py-2 shadow-sm">
                        <span className="text-sm font-semibold text-slate-700">{selectedItems.length} selected</span>
                        <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setSelectedIds([])}>Clear</Button>
                        <div className="ml-auto flex gap-2">
                            <Can module="po_approvals" action="approve">
                                <Button variant="outline" size="sm" className="h-8 border-red-600 text-red-600 hover:bg-red-50" onClick={() => { setBulkComment(""); setBulkMode("reject"); }}>
                                    <XCircle className="h-4 w-4 mr-1" /> Reject selected
                                </Button>
                            </Can>
                            <Can module="po_approvals" action="approve">
                                <Button size="sm" className="h-8 bg-green-600 hover:bg-green-700 text-white" onClick={() => setBulkMode("approve")}>
                                    <CheckCircle2 className="h-4 w-4 mr-1" /> Approve selected
                                </Button>
                            </Can>
                        </div>
                    </div>
                )}
                <Card className="border-slate-200 shadow-sm">
                    <CardHeader className="bg-slate-50/50 border-b">
                        <CardTitle className="text-lg font-semibold">
                            {statusFilter === "pending_approval" && `Pending Requests (${filteredApprovals.length})`}
                            {statusFilter === "approved" && `Approved Requests (${filteredApprovals.length})`}
                            {statusFilter === "rejected" && `Rejected Requests (${filteredApprovals.length})`}
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="p-0">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-10">
                                        {statusFilter === "pending_approval" && actionableVisible.length > 0 && (
                                            <Checkbox
                                                aria-label="Select all"
                                                checked={actionableVisible.every((i) => selectedIds.includes(i.id))}
                                                onCheckedChange={(c) => setSelectedIds(c ? actionableVisible.map((i) => i.id) : [])}
                                            />
                                        )}
                                    </TableHead>
                                    <TableHead className="font-bold">Annexure No.</TableHead>
                                    <TableHead className="font-bold">Project</TableHead>
                                    <TableHead className="font-bold">Vendor</TableHead>
                                    <TableHead className="font-bold text-right">Amount</TableHead>
                                    <TableHead className="font-bold">Date</TableHead>
                                    <TableHead className="text-right font-bold w-[280px]">Actions</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {loading ? (
                                    <TableRow>
                                        <TableCell colSpan={7} className="text-center py-12 text-muted-foreground">
                                            <Loader2 className="h-5 w-5 animate-spin inline-block mr-2 align-middle" /> Loading...
                                        </TableCell>
                                    </TableRow>
                                ) : searched.length === 0 ? (
                                    <TableRow>
                                        <TableCell colSpan={7} className="text-center py-12 text-muted-foreground italic">
                                            {tokens.length > 0 && "No approvals match your search."}
                                            {tokens.length === 0 && statusFilter === "pending_approval" && "No pending Annexure approvals."}
                                            {tokens.length === 0 && statusFilter === "approved" && "No approved Annexure approvals."}
                                            {tokens.length === 0 && statusFilter === "rejected" && "No rejected Annexure approvals."}
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    pageItems.map((item) => (
                                        <TableRow key={item.id} className={item.source === 'manual' ? "bg-amber-50/60 hover:bg-amber-50 border-l-4 border-l-amber-500" : "hover:bg-slate-50/50"}>
                                            <TableCell className="w-10">
                                                {statusFilter === "pending_approval" && canAct(item) && (
                                                    <Checkbox
                                                        aria-label="Select"
                                                        checked={selectedIds.includes(item.id)}
                                                        onCheckedChange={(c) => toggleOne(item.id, !!c)}
                                                    />
                                                )}
                                            </TableCell>
                                            <TableCell className="font-bold text-primary">
                                                {item.po_number}
                                                {item.type === 'Request' && (
                                                    <Badge variant="secondary" className="ml-2 bg-orange-50 text-orange-600 border-orange-200 text-[10px] h-4 px-1">REQ</Badge>
                                                )}
                                                {item.source === 'manual' && (
                                                    <Badge variant="secondary" className="ml-2 bg-sky-50 text-sky-700 border-sky-200 text-[10px] h-4 px-1">Direct PO</Badge>
                                                )}
                                                {item.source === 'manual' && (
                                                    <DirectPoApprovalNotice compact info={{ directReason: item.directReason, directStatus: item.directStatus, directFlags: item.directFlags }} />
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                <div className="flex items-center gap-2">
                                                    <Building2 className="h-4 w-4 text-slate-400" />
                                                    <span className="font-medium">{item.project_name}</span>
                                                </div>
                                            </TableCell>
                                            <TableCell>
                                                <div className="flex items-center gap-2">
                                                    {item.type === 'Annexure' ? (
                                                        <Truck className="h-4 w-4 text-slate-400" />
                                                    ) : (
                                                        <User className="h-4 w-4 text-slate-400" />
                                                    )}
                                                    <span>{item.vendor_name}</span>
                                                </div>
                                            </TableCell>
                                            <TableCell className="text-right font-bold text-green-700">
                                                {item.type === 'Annexure' ? (
                                                    `₹${parseFloat(item.total_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}`
                                                ) : (
                                                    <span className="text-slate-400 italic font-normal text-xs">Pending</span>
                                                )}
                                            </TableCell>
                                            <TableCell className="text-xs text-muted-foreground">
                                                <div className="flex items-center gap-1">
                                                    <Clock className="h-3 w-3" />
                                                    {new Date(item.created_at).toLocaleDateString()}
                                                </div>
                                            </TableCell>
                                            <TableCell className="text-right">
                                                <div className="flex justify-end gap-2">
                                                    <Button variant="outline" size="sm" onClick={() => setLocation(item.type === 'Annexure' ? `/purchase-orders/${item.id}?mode=approval` : `/po-requests/${item.id}?mode=approval`)}>
                                                        <Eye className="h-4 w-4 mr-1" /> View
                                                    </Button>
                                                    {!(item.status === "pending_approval" || item.status === "pending") ? null : item.source === 'manual' && !isAdmin ? (
                                                        <span className="text-xs text-muted-foreground italic self-center">Admin approval required</span>
                                                    ) : (
                                                        <>
                                                            <Can module="po_approvals" action="approve">
                                                                <Button variant="outline" size="sm" className="border-red-600 text-red-600 hover:bg-red-50" onClick={() => { setSelectedItem(item); setApprovalAction("reject"); setShowApprovalDialog(true); }}>
                                                                    <XCircle className="h-4 w-4 mr-1" /> Reject
                                                                </Button>
                                                            </Can>
                                                            <Can module="po_approvals" action="approve">
                                                                <Button size="sm" className="bg-green-600 hover:bg-green-700 text-white" disabled={checkingId === item.id || isSubmitting} onClick={() => handleApproveClick(item)}>
                                                                    <CheckCircle2 className="h-4 w-4 mr-1" /> Approve
                                                                </Button>
                                                            </Can>
                                                        </>
                                                    )}
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    ))
                                )}
                            </TableBody>
                        </Table>
                        {searched.length > PAGE_SIZE && (
                            <div className="flex items-center justify-between px-4 py-3 border-t text-xs text-muted-foreground">
                                <span>
                                    Showing {(Math.min(page, totalPages) - 1) * PAGE_SIZE + 1}-{Math.min(Math.min(page, totalPages) * PAGE_SIZE, searched.length)} of {searched.length}
                                </span>
                                <div className="flex items-center gap-2">
                                    <Button variant="outline" size="sm" className="h-8" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
                                    <span>Page {Math.min(page, totalPages)} of {totalPages}</span>
                                    <Button variant="outline" size="sm" className="h-8" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Next</Button>
                                </div>
                            </div>
                        )}
                    </CardContent>
                </Card>
            </div>

            {/* Bulk approve: lists every selected PO with its changes for review */}
            <Dialog open={bulkMode === "approve"} onOpenChange={(o) => { if (!o && !bulkRunning) setBulkMode(null); }}>
                <DialogContent className="max-w-3xl max-h-[88vh] overflow-hidden flex flex-col">
                    <DialogHeader>
                        <DialogTitle>Approve {selectedItems.length} selected item(s)</DialogTitle>
                        <DialogDescription>Review the changes in each Annexure below, then press OK to approve all of them.</DialogDescription>
                    </DialogHeader>
                    <div className="overflow-auto flex-1 space-y-3 pr-1">
                        {selectedItems.map((it) => (
                            <div key={it.id} className="border rounded-md p-3">
                                <div className="flex items-center justify-between gap-2 mb-1">
                                    <span className="font-bold text-primary text-sm">{it.po_number}</span>
                                    <span className="text-xs text-muted-foreground truncate">{it.vendor_name}{it.type === "Annexure" ? ` · ₹${parseFloat(it.total_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}` : ""}</span>
                                </div>
                                {it.source === "manual" && (
                                    <div className="mb-2"><DirectPoApprovalNotice compact info={{ directReason: it.directReason, directStatus: it.directStatus, directFlags: it.directFlags }} /></div>
                                )}
                                {it.type === "Annexure"
                                    ? <PoApprovalChanges poId={it.id} compact previewCount={2} />
                                    : <p className="text-sm text-muted-foreground">PO request.</p>}
                            </div>
                        ))}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setBulkMode(null)} disabled={bulkRunning}>Cancel</Button>
                        <Button className="bg-green-600 hover:bg-green-700 text-white" onClick={() => runBulk("approve")} disabled={bulkRunning || selectedItems.length === 0}>
                            {bulkRunning ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                            OK, Approve {selectedItems.length}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Bulk reject: one reason applied to every selected item */}
            <Dialog open={bulkMode === "reject"} onOpenChange={(o) => { if (!o && !bulkRunning) setBulkMode(null); }}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Reject {selectedItems.length} selected item(s)</DialogTitle>
                        <DialogDescription>
                            {selectedItems.map((i) => i.po_number).slice(0, 6).join(", ")}{selectedItems.length > 6 ? ` and ${selectedItems.length - 6} more` : ""}. The reason below is saved on each one.
                        </DialogDescription>
                    </DialogHeader>
                    <Textarea
                        placeholder="Reason for rejection (required)..."
                        value={bulkComment}
                        onChange={(e) => setBulkComment(e.target.value)}
                        className="min-h-[100px]"
                    />
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setBulkMode(null)} disabled={bulkRunning}>Cancel</Button>
                        <Button className="bg-red-600 hover:bg-red-700 text-white" onClick={() => runBulk("reject")} disabled={bulkRunning || !bulkComment.trim() || selectedItems.length === 0}>
                            {bulkRunning ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                            Reject {selectedItems.length}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Approve confirmation - only shown when the PO has changes */}
            <Dialog open={!!confirmItem} onOpenChange={(o) => { if (!o && !isSubmitting) setConfirmItem(null); }}>
                <DialogContent className="max-w-4xl max-h-[85vh] overflow-hidden flex flex-col">
                    <DialogHeader>
                        <DialogTitle>Review changes and approve</DialogTitle>
                        <DialogDescription>
                            {confirmItem?.source === 'manual' && confirmChanges?.has === false
                                ? `${confirmItem?.po_number} is a direct PO. Review the reason below, then press OK to approve.`
                                : `${confirmItem?.po_number} has changes. Review them, then press OK to approve.`}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="overflow-auto flex-1 pr-1">
                        {confirmItem?.source === 'manual' && (
                            <div className="mb-3">
                                <DirectPoApprovalNotice info={{ directReason: confirmItem.directReason, directStatus: confirmItem.directStatus, directFlags: confirmItem.directFlags }} />
                            </div>
                        )}
                        {confirmItem && confirmChanges?.has !== false && <PoApprovalChanges poId={confirmItem.id} data={confirmChanges} />}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setConfirmItem(null)} disabled={isSubmitting}>Cancel</Button>
                        <Button className="bg-green-600 hover:bg-green-700 text-white" onClick={() => confirmItem && approveNow(confirmItem)} disabled={isSubmitting}>
                            {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                            OK, Approve
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Approval Dialog */}
            <Dialog open={showApprovalDialog} onOpenChange={setShowApprovalDialog}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{approvalAction === "approve" ? "Approve" : "Reject"} {selectedItem?.type === 'Annexure' ? 'Annexure' : 'Request'}</DialogTitle>
                        <DialogDescription>
                            {approvalAction === "approve"
                                ? `Confirming approval for ${selectedItem?.type === 'Annexure' ? 'Annexure' : 'Request'} No. ${selectedItem?.po_number}.`
                                : `Please provide a reason for rejecting ${selectedItem?.type === 'Annexure' ? 'Annexure' : 'Request'} No. ${selectedItem?.po_number}.`}
                        </DialogDescription>
                    </DialogHeader>
                    {selectedItem?.source === 'manual' && (
                        <DirectPoApprovalNotice info={{ directReason: selectedItem.directReason, directStatus: selectedItem.directStatus, directFlags: selectedItem.directFlags }} />
                    )}
                    <div className="py-4">
                        <Textarea
                            placeholder="Enter your comments here..."
                            value={comment}
                            onChange={(e) => setComment(e.target.value)}
                            className="min-h-[100px]"
                        />
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowApprovalDialog(false)} disabled={isSubmitting}>Cancel</Button>
                        <Button
                            className={approvalAction === "approve" ? "bg-green-600 hover:bg-green-700 text-white" : "bg-red-600 hover:bg-red-700 text-white"}
                            onClick={handleApproval}
                            disabled={isSubmitting || (approvalAction === "reject" && !comment.trim())}
                        >
                            {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                            {approvalAction === "approve" ? "Approve" : "Reject"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </Layout>
    );
}