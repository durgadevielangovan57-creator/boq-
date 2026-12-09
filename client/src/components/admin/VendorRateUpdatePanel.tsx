import { useCallback, useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { Check, ChevronDown, ChevronUp, Copy, ExternalLink, Link2, Loader2, MessageCircle, Search, Store } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, getJSON } from "@/lib/api";

/**
 * Vendor-Wise Rate Update (Materials Validity Check).
 * Pick a vendor, choose all its materials or specific ones, and generate a
 * unique link to send over WhatsApp / e-mail. The vendor proposes new rates on
 * a public page; proposals are reviewed in <VendorRateProposalsReview />.
 * Nothing on this panel changes a material rate.
 */

interface Vendor { id: string; name: string; material_count: number }
interface Mat { id: string; name: string; code: string | null; unit: string | null; category: string | null; rate: string | number | null; last_updated: string | null }
interface LinkRow {
    token: string; shop_id: string; shop_name: string | null; created_by: string | null; created_at: string; expires_at: string | null;
    total: number; pending: number; submitted: number; approved: number; rejected: number; cancelled: number;
}

const inr = (v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === "") return "—";
    const n = Number(v);
    return Number.isNaN(n) ? "—" : `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmt = (v: string | null) => {
    if (!v) return "—";
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? "—" : format(d, "dd MMM yyyy");
};
const linkUrl = (token: string) => `${window.location.origin}/vendor-rates/${token}`;
const whatsappUrl = (token: string, vendor?: string | null) =>
    `https://wa.me/?text=${encodeURIComponent(
        `Hello${vendor ? ` ${vendor}` : ""}, please review your current material rates and enter your latest rates using this link:\n${linkUrl(token)}`,
    )}`;

async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            document.body.removeChild(ta);
            return ok;
        } catch {
            return false;
        }
    }
}

export function VendorRateUpdatePanel({ canEdit = false }: { canEdit?: boolean }) {
    const { toast } = useToast();
    const [open, setOpen] = useState(false);
    const [tab, setTab] = useState<"create" | "links">("create");

    // step 1: vendor
    const [vendors, setVendors] = useState<Vendor[]>([]);
    const [vendorSearch, setVendorSearch] = useState("");
    const [vendorsLoading, setVendorsLoading] = useState(false);
    const [vendor, setVendor] = useState<Vendor | null>(null);

    // step 2: materials
    const [mode, setMode] = useState<"all" | "selected">("all");
    const [mats, setMats] = useState<Mat[]>([]);
    const [matsLoading, setMatsLoading] = useState(false);
    const [matSearch, setMatSearch] = useState("");
    const [picked, setPicked] = useState<Set<string>>(new Set());

    // step 3: link
    const [days, setDays] = useState(14);
    const [creating, setCreating] = useState(false);
    const [created, setCreated] = useState<{ token: string; shop_name: string | null; material_count: number; expires_at: string | null } | null>(null);
    const [copied, setCopied] = useState<string | null>(null);

    // links list
    const [links, setLinks] = useState<LinkRow[]>([]);
    const [linksLoading, setLinksLoading] = useState(false);

    const loadVendors = useCallback(async (q: string) => {
        setVendorsLoading(true);
        try {
            const d: any = await getJSON(`/api/vendor-rate-requests/vendors${q ? `?search=${encodeURIComponent(q)}` : ""}`);
            setVendors(Array.isArray(d?.vendors) ? d.vendors : []);
        } catch (e: any) {
            toast({ title: "Could not load vendors", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setVendorsLoading(false);
        }
    }, [toast]);

    useEffect(() => {
        if (!open || tab !== "create") return;
        const t = setTimeout(() => loadVendors(vendorSearch.trim()), 250);
        return () => clearTimeout(t);
    }, [open, tab, vendorSearch, loadVendors]);

    // materials load once a vendor is chosen and "specific materials" is picked
    useEffect(() => {
        if (!vendor || mode !== "selected") return;
        let cancelled = false;
        setMatsLoading(true);
        getJSON(`/api/vendor-rate-requests/vendors/${vendor.id}/materials`)
            .then((d: any) => { if (!cancelled) setMats(Array.isArray(d?.materials) ? d.materials : []); })
            .catch((e: any) => { if (!cancelled) toast({ title: "Could not load materials", description: e?.message || "Please try again", variant: "destructive" }); })
            .finally(() => { if (!cancelled) setMatsLoading(false); });
        return () => { cancelled = true; };
    }, [vendor, mode, toast]);

    const loadLinks = useCallback(async () => {
        setLinksLoading(true);
        try {
            const d: any = await getJSON("/api/vendor-rate-requests/links");
            setLinks(Array.isArray(d?.links) ? d.links : []);
        } catch (e: any) {
            toast({ title: "Could not load links", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setLinksLoading(false);
        }
    }, [toast]);

    useEffect(() => {
        if (open && tab === "links") loadLinks();
    }, [open, tab, loadLinks]);

    const visibleMats = useMemo(() => {
        const q = matSearch.trim().toLowerCase();
        return q ? mats.filter((m) => `${m.name} ${m.code || ""} ${m.category || ""}`.toLowerCase().includes(q)) : mats;
    }, [mats, matSearch]);

    const chooseVendor = (v: Vendor) => {
        setVendor(v);
        setMode("all");
        setMats([]);
        setPicked(new Set());
        setMatSearch("");
        setCreated(null);
    };

    const canCreate = canEdit && !!vendor && (mode === "all" || picked.size > 0) && !creating;

    const create = async () => {
        if (!vendor) return;
        setCreating(true);
        try {
            const res = await apiFetch("/api/vendor-rate-requests/links", {
                method: "POST",
                body: JSON.stringify({ shop_id: vendor.id, mode, material_ids: mode === "selected" ? Array.from(picked) : undefined, expires_in_days: days }),
            });
            const d = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(d?.message || "Could not generate link");
            setCreated(d);
            toast({ title: "Link generated", description: `${d.material_count} materials for ${d.shop_name || vendor.name}` });
        } catch (e: any) {
            toast({ title: "Could not generate link", description: e?.message || "Please try again", variant: "destructive" });
        } finally {
            setCreating(false);
        }
    };

    const copy = async (token: string) => {
        const ok = await copyText(linkUrl(token));
        setCopied(ok ? token : null);
        toast(ok ? { title: "Link copied" } : { title: "Could not copy", description: "Select the link and copy it manually.", variant: "destructive" });
        if (ok) setTimeout(() => setCopied((c) => (c === token ? null : c)), 2000);
    };

    const revoke = async (token: string) => {
        if (!window.confirm("Deactivate this link? The vendor will no longer be able to submit rates on it. Rates already approved are not affected.")) return;
        try {
            const res = await apiFetch(`/api/vendor-rate-requests/links/${token}/cancel`, { method: "POST", body: JSON.stringify({}) });
            if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || "Failed");
            toast({ title: "Link deactivated" });
            loadLinks();
        } catch (e: any) {
            toast({ title: "Could not deactivate link", description: e?.message || "Please try again", variant: "destructive" });
        }
    };

    return (
        <Card id="vendor-rate-update-section" className="p-4 scroll-mt-24">
            <button type="button" onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between gap-3 text-left">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="h-9 w-9 rounded-lg bg-sky-100 flex items-center justify-center shrink-0">
                        <Store className="h-5 w-5 text-sky-700" />
                    </div>
                    <div className="min-w-0">
                        <p className="font-semibold text-sm leading-tight">Vendor-Wise Filter: Request Rate Update</p>
                        <p className="text-xs text-muted-foreground truncate">Pick a vendor and send them a link to propose new rates for their materials</p>
                    </div>
                </div>
                {open ? <ChevronUp className="h-4 w-4 shrink-0" /> : <ChevronDown className="h-4 w-4 shrink-0" />}
            </button>

            {open && (
                <div className="mt-4 space-y-4">
                    <div className="flex gap-2">
                        {(["create", "links"] as const).map((t) => (
                            <button
                                key={t}
                                type="button"
                                onClick={() => setTab(t)}
                                className={`px-3 py-1.5 rounded-full border text-xs font-medium transition-colors ${tab === t ? "bg-sky-600 text-white border-sky-600" : "bg-white hover:bg-slate-50 text-slate-700"}`}
                            >
                                {t === "create" ? "New link" : "Links sent"}
                            </button>
                        ))}
                    </div>

                    {tab === "create" && (
                        <div className="grid gap-4 lg:grid-cols-2">
                            {/* vendor */}
                            <div className="space-y-2">
                                <p className="text-sm font-medium">1. Choose a vendor</p>
                                <div className="relative">
                                    <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                    <Input value={vendorSearch} onChange={(e) => setVendorSearch(e.target.value)} placeholder="Search vendors" className="pl-9 h-9" />
                                </div>
                                <div className="border rounded-lg max-h-64 overflow-y-auto divide-y">
                                    {vendorsLoading && <div className="p-3 text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading vendors</div>}
                                    {!vendorsLoading && vendors.length === 0 && <div className="p-3 text-sm text-muted-foreground">No vendors with approved materials found.</div>}
                                    {vendors.map((v) => (
                                        <button
                                            key={v.id}
                                            type="button"
                                            onClick={() => chooseVendor(v)}
                                            className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50 ${vendor?.id === v.id ? "bg-sky-50" : ""}`}
                                        >
                                            <span className="truncate">{v.name}</span>
                                            <span className="text-xs text-muted-foreground shrink-0">{v.material_count} materials</span>
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* materials + link */}
                            <div className="space-y-3">
                                <p className="text-sm font-medium">2. Choose materials</p>
                                {!vendor ? (
                                    <p className="text-sm text-muted-foreground">Select a vendor first.</p>
                                ) : (
                                    <>
                                        <div className="space-y-1.5 text-sm">
                                            <label className="flex items-center gap-2 cursor-pointer">
                                                <input type="radio" name="vr-mode" checked={mode === "all"} onChange={() => setMode("all")} />
                                                All materials of {vendor.name} ({vendor.material_count})
                                            </label>
                                            <label className="flex items-center gap-2 cursor-pointer">
                                                <input type="radio" name="vr-mode" checked={mode === "selected"} onChange={() => setMode("selected")} />
                                                Specific materials
                                            </label>
                                        </div>

                                        {mode === "selected" && (
                                            <div className="space-y-2">
                                                <div className="flex items-center gap-2">
                                                    <Input value={matSearch} onChange={(e) => setMatSearch(e.target.value)} placeholder="Search materials" className="h-8" />
                                                    <Button type="button" size="sm" variant="outline" className="h-8 shrink-0" onClick={() => setPicked((p) => { const n = new Set(p); visibleMats.forEach((m) => n.add(m.id)); return n; })}>
                                                        Select shown
                                                    </Button>
                                                    <Button type="button" size="sm" variant="ghost" className="h-8 shrink-0" onClick={() => setPicked(new Set())}>Clear</Button>
                                                </div>
                                                <div className="border rounded-lg max-h-64 overflow-y-auto divide-y">
                                                    {matsLoading && <div className="p-3 text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading materials</div>}
                                                    {!matsLoading && visibleMats.length === 0 && <div className="p-3 text-sm text-muted-foreground">No materials found.</div>}
                                                    {visibleMats.map((m) => (
                                                        <label key={m.id} className="flex items-center gap-3 px-3 py-2 text-sm cursor-pointer hover:bg-slate-50">
                                                            <Checkbox
                                                                checked={picked.has(m.id)}
                                                                onCheckedChange={(c) => setPicked((p) => { const n = new Set(p); if (c) n.add(m.id); else n.delete(m.id); return n; })}
                                                            />
                                                            <span className="min-w-0 flex-1">
                                                                <span className="block truncate">{m.name}</span>
                                                                <span className="block text-xs text-muted-foreground truncate">{[m.code, m.category].filter(Boolean).join(" • ")}</span>
                                                            </span>
                                                            <span className="text-xs text-slate-600 shrink-0">{inr(m.rate)}</span>
                                                        </label>
                                                    ))}
                                                </div>
                                                <p className="text-xs text-muted-foreground">{picked.size} selected</p>
                                            </div>
                                        )}

                                        <div className="flex flex-wrap items-center gap-2 pt-1">
                                            <label className="text-sm text-slate-600" htmlFor="vr-days">Link valid for</label>
                                            <select id="vr-days" value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-9 rounded-md border bg-white px-2 text-sm">
                                                {[7, 14, 30, 60].map((d) => <option key={d} value={d}>{d} days</option>)}
                                            </select>
                                            <Button onClick={create} disabled={!canCreate} className="ml-auto">
                                                {creating ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Link2 className="h-4 w-4 mr-2" />}
                                                Generate link
                                            </Button>
                                        </div>
                                        {!canEdit && <p className="text-xs text-muted-foreground">Only Admin and Purchase Team can generate links.</p>}
                                    </>
                                )}

                                {created && (
                                    <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 space-y-2">
                                        <p className="text-sm font-medium">
                                            Link ready for {created.shop_name || vendor?.name} ({created.material_count} materials)
                                        </p>
                                        <Input readOnly value={linkUrl(created.token)} onFocus={(e) => e.currentTarget.select()} className="h-9 bg-white text-xs" />
                                        <div className="flex flex-wrap gap-2">
                                            <Button size="sm" variant="outline" onClick={() => copy(created.token)}>
                                                {copied === created.token ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />} Copy link
                                            </Button>
                                            <Button size="sm" className="bg-green-600 hover:bg-green-700 text-white" asChild>
                                                <a href={whatsappUrl(created.token, created.shop_name)} target="_blank" rel="noopener noreferrer">
                                                    <MessageCircle className="h-4 w-4 mr-1" /> Send on WhatsApp
                                                </a>
                                            </Button>
                                            <Button size="sm" variant="ghost" asChild>
                                                <a href={linkUrl(created.token)} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4 mr-1" /> Preview</a>
                                            </Button>
                                        </div>
                                        <p className="text-xs text-muted-foreground">Valid until {fmt(created.expires_at)}. Anyone with this link can submit rates for these materials, so share it only with the vendor.</p>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {tab === "links" && (
                        <div className="overflow-x-auto border rounded-lg">
                            <table className="w-full text-sm">
                                <thead className="bg-slate-50 text-xs text-slate-600">
                                    <tr>
                                        <th className="text-left px-3 py-2 font-semibold">Vendor</th>
                                        <th className="text-left px-3 py-2 font-semibold">Created</th>
                                        <th className="text-left px-3 py-2 font-semibold">Valid until</th>
                                        <th className="text-left px-3 py-2 font-semibold">Progress</th>
                                        <th className="text-right px-3 py-2 font-semibold">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {linksLoading && <tr><td colSpan={5} className="text-center py-6"><Loader2 className="h-4 w-4 animate-spin inline" /></td></tr>}
                                    {!linksLoading && links.length === 0 && <tr><td colSpan={5} className="text-center text-muted-foreground py-8">No links created yet.</td></tr>}
                                    {links.map((l) => {
                                        const expired = l.expires_at ? new Date(l.expires_at).getTime() < Date.now() : false;
                                        const live = !expired && (l.pending > 0 || l.submitted > 0);
                                        return (
                                            <tr key={l.token} className="border-t">
                                                <td className="px-3 py-2">
                                                    <div className="font-medium leading-tight">{l.shop_name || "—"}</div>
                                                    <div className="text-xs text-muted-foreground">{l.total} materials • by {l.created_by || "—"}</div>
                                                </td>
                                                <td className="px-3 py-2 text-xs whitespace-nowrap">{fmt(l.created_at)}</td>
                                                <td className="px-3 py-2 text-xs whitespace-nowrap">
                                                    {fmt(l.expires_at)} {expired && <Badge className="ml-1 bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-100">Expired</Badge>}
                                                </td>
                                                <td className="px-3 py-2 text-xs">
                                                    <div className="flex flex-wrap gap-1">
                                                        {l.pending > 0 && <Badge variant="outline">{l.pending} awaiting vendor</Badge>}
                                                        {l.submitted > 0 && <Badge className="bg-emerald-100 text-emerald-800 border-emerald-300 hover:bg-emerald-100">{l.submitted} to review</Badge>}
                                                        {l.approved > 0 && <Badge className="bg-green-100 text-green-800 border-green-200 hover:bg-green-100">{l.approved} updated</Badge>}
                                                        {l.rejected > 0 && <Badge variant="outline">{l.rejected} rejected</Badge>}
                                                        {l.cancelled > 0 && <Badge variant="outline">{l.cancelled} deactivated</Badge>}
                                                    </div>
                                                </td>
                                                <td className="px-3 py-2 text-right whitespace-nowrap">
                                                    {live && (
                                                        <>
                                                            <Button size="sm" variant="outline" className="h-8 mr-1" onClick={() => copy(l.token)}>
                                                                {copied === l.token ? <Check className="h-3.5 w-3.5 mr-1" /> : <Copy className="h-3.5 w-3.5 mr-1" />} Copy
                                                            </Button>
                                                            <Button size="sm" variant="outline" className="h-8 mr-1" asChild>
                                                                <a href={whatsappUrl(l.token, l.shop_name)} target="_blank" rel="noopener noreferrer"><MessageCircle className="h-3.5 w-3.5 mr-1" /> WhatsApp</a>
                                                            </Button>
                                                            {canEdit && <Button size="sm" variant="ghost" className="h-8 text-red-600" onClick={() => revoke(l.token)}>Deactivate</Button>}
                                                        </>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}
        </Card>
    );
}

export default VendorRateUpdatePanel;