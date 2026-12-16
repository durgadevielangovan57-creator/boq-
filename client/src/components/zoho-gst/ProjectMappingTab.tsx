import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Edit3,
  Link2,
  RefreshCw,
  Search,
  Trash2,
  Unlink,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import apiFetch from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

export interface MappingOverviewData {
  boqProjects: { boqProjectId: string; boqProjectName: string; client: string; status: string }[];
  zohoProjects: { zohoProjectId: string; projectName: string; customerName: string; status: string }[];
  mappings: {
    boqProjectId: string;
    boqProjectName: string;
    client: string;
    zohoProjectId: string;
    zohoProjectName: string;
    zohoCustomerName: string;
    mappedBy: string;
    mappedAt: string;
  }[];
  unmappedBoqProjects: { boqProjectId: string; boqProjectName: string; client: string; status: string }[];
  unmappedZohoProjects: { zohoProjectId: string; projectName: string; customerName: string; status: string }[];
  zohoWarning?: string | null;
}

interface ProjectMappingTabProps {
  data: MappingOverviewData | null;
  loading: boolean;
  isAdmin: boolean;
  onRefresh: () => void;
}

function SearchablePicker({
  placeholder,
  value,
  options,
  onSelect,
}: {
  placeholder: string;
  value: string;
  options: { id: string; label: string; sub?: string; disabled?: boolean }[];
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const selected = options.find((o) => o.id === value);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t
      ? options.filter((o) => o.label.toLowerCase().includes(t) || (o.sub && o.sub.toLowerCase().includes(t))).slice(0, 120)
      : options.slice(0, 120);
  }, [options, q]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className="w-full justify-between h-9 text-xs font-normal cursor-pointer">
          <span className="truncate">{selected ? selected.label : placeholder}</span>
          <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0 ml-2" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[340px] p-2" align="start">
        <div className="space-y-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
            <Input
              placeholder="Search projects..."
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="h-8 pl-8 text-xs"
              autoFocus
            />
          </div>
          <div className="max-h-60 overflow-y-auto space-y-0.5 text-xs">
            {filtered.map((o) => (
              <button
                key={o.id}
                type="button"
                disabled={o.disabled}
                onClick={() => {
                  onSelect(o.id);
                  setOpen(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left cursor-pointer ${
                  o.disabled
                    ? "opacity-45 cursor-not-allowed bg-muted/40"
                    : value === o.id
                    ? "bg-primary/10 text-primary font-semibold"
                    : "hover:bg-muted"
                }`}
              >
                <div className="min-w-0 pr-2">
                  <div className="truncate">{o.label}</div>
                  {o.sub && <div className="text-[10px] text-muted-foreground truncate">{o.sub}</div>}
                </div>
                {value === o.id && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            ))}
            {filtered.length === 0 && (
              <div className="py-4 text-center text-muted-foreground">No matching projects</div>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ProjectMappingTab({ data, loading, isAdmin, onRefresh }: ProjectMappingTabProps) {
  const { toast } = useToast();
  const [viewFilter, setViewFilter] = useState<"all" | "mapped" | "unmapped">("all");
  const [search, setSearch] = useState("");
  const [selectedBoqId, setSelectedBoqId] = useState("");
  const [selectedZohoId, setSelectedZohoId] = useState("");
  const [saving, setSaving] = useState(false);

  // Edit modal
  const [editTarget, setEditTarget] = useState<any | null>(null);
  const [editZohoId, setEditZohoId] = useState("");

  const mappedZohoSet = useMemo(
    () => new Set((data?.mappings || []).map((m) => m.zohoProjectId)),
    [data]
  );

  const boqOptions = useMemo(() => {
    const mappedBoqSet = new Set((data?.mappings || []).map((m) => m.boqProjectId));
    return (data?.boqProjects || []).map((p) => ({
      id: p.boqProjectId,
      label: p.boqProjectName,
      sub: `${p.client || "No client"}${mappedBoqSet.has(p.boqProjectId) ? " • Already mapped" : ""}`,
    }));
  }, [data]);

  const zohoOptions = useMemo(() => {
    return (data?.zohoProjects || []).map((z) => {
      const taken = mappedZohoSet.has(z.zohoProjectId);
      return {
        id: z.zohoProjectId,
        label: z.projectName,
        sub: `${z.customerName || "Zoho Project"}${taken ? " • Already mapped to another BOQ project" : ""}`,
        disabled: taken,
      };
    });
  }, [data, mappedZohoSet]);

  const handleSaveMapping = async (boqId: string, zohoId: string, confirmReassign = false) => {
    if (!boqId || !zohoId) {
      toast({ title: "Select both projects", description: "Choose a BOQ project and a Zoho Books project.", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch("/api/zoho-vendor-bills-gst/projects/mapping", {
        method: "POST",
        body: JSON.stringify({ boqProjectId: boqId, zohoProjectId: zohoId, confirmReassign }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast({ title: "Mapping failed", description: d?.error || `Error ${res.status}`, variant: "destructive" });
        return;
      }
      toast({ title: "Project mapped", description: `${d.mapping.boqProjectName} linked to ${d.mapping.zohoProjectName}` });
      setSelectedBoqId("");
      setSelectedZohoId("");
      setEditTarget(null);
      onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteMapping = async (boqProjectId: string, name: string) => {
    setSaving(true);
    try {
      const res = await apiFetch(`/api/zoho-vendor-bills-gst/projects/mapping/${encodeURIComponent(boqProjectId)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        toast({ title: "Mapping removed", description: `Unlinked ${name}` });
        onRefresh();
      } else {
        const d = await res.json().catch(() => ({}));
        toast({ title: "Could not remove mapping", description: d?.error || "Failed", variant: "destructive" });
      }
    } finally {
      setSaving(false);
    }
  };

  const filteredMappings = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.mappings || []).filter(
      (m) =>
        !q ||
        m.boqProjectName.toLowerCase().includes(q) ||
        m.zohoProjectName.toLowerCase().includes(q) ||
        m.client.toLowerCase().includes(q)
    );
  }, [data, search]);

  const filteredUnmappedBoq = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.unmappedBoqProjects || []).filter(
      (p) => !q || p.boqProjectName.toLowerCase().includes(q) || p.client.toLowerCase().includes(q)
    );
  }, [data, search]);

  return (
    <div className="space-y-5">
      {/* KPI Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Card className="border border-border shadow-none">
          <CardContent className="p-4">
            <div className="text-[11px] font-semibold uppercase text-muted-foreground">Mapped Projects</div>
            <div className="text-2xl font-bold text-emerald-700 mt-1">{data?.mappings.length ?? 0}</div>
            <div className="text-xs text-muted-foreground">Linked 1:1 by BOQ ID & Zoho Project ID</div>
          </CardContent>
        </Card>
        <Card className="border border-border shadow-none">
          <CardContent className="p-4">
            <div className="text-[11px] font-semibold uppercase text-muted-foreground">Unmapped BOQ Projects</div>
            <div className="text-2xl font-bold text-amber-700 mt-1">{data?.unmappedBoqProjects.length ?? 0}</div>
            <div className="text-xs text-muted-foreground">Of {data?.boqProjects.length ?? 0} total BOQ projects</div>
          </CardContent>
        </Card>
        <Card className="border border-border shadow-none">
          <CardContent className="p-4">
            <div className="text-[11px] font-semibold uppercase text-muted-foreground">Unmapped Zoho Projects</div>
            <div className="text-2xl font-bold text-foreground mt-1">{data?.unmappedZohoProjects.length ?? 0}</div>
            <div className="text-xs text-muted-foreground">Of {data?.zohoProjects.length ?? 0} total Zoho projects</div>
          </CardContent>
        </Card>
      </div>

      {/* Create Mapping Card (Admin Only) */}
      <Card className="border border-border shadow-none">
        <CardHeader className="p-4 pb-3 border-b border-border flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-sm font-bold flex items-center gap-2">
              <Link2 className="h-4 w-4 text-primary" />
              Manual BOQ ↔ Zoho Books Project Mapping
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Project names can differ completely. Mappings are saved permanently by ID and never auto-confirmed by name.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading} className="h-8 text-xs gap-1.5 cursor-pointer">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh Projects
          </Button>
        </CardHeader>
        <CardContent className="p-4">
          {!isAdmin ? (
            <div className="flex items-center gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-3">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Only authorized Admins can create or modify project mappings. You have read-only access.</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
              <div className="md:col-span-5 space-y-1">
                <label className="text-xs font-semibold text-foreground">BOQ Project</label>
                <SearchablePicker
                  placeholder="Select BOQ project..."
                  value={selectedBoqId}
                  options={boqOptions}
                  onSelect={setSelectedBoqId}
                />
              </div>
              <div className="md:col-span-5 space-y-1">
                <label className="text-xs font-semibold text-foreground">Zoho Books Project</label>
                <SearchablePicker
                  placeholder="Select Zoho Books project..."
                  value={selectedZohoId}
                  options={zohoOptions}
                  onSelect={setSelectedZohoId}
                />
              </div>
              <div className="md:col-span-2">
                <Button
                  className="w-full h-9 text-xs font-semibold cursor-pointer"
                  disabled={saving || !selectedBoqId || !selectedZohoId}
                  onClick={() => handleSaveMapping(selectedBoqId, selectedZohoId)}
                >
                  {saving ? "Saving..." : "Save Mapping"}
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          {(["all", "mapped", "unmapped"] as const).map((tab) => (
            <Button
              key={tab}
              size="sm"
              variant={viewFilter === tab ? "default" : "outline"}
              className="h-8 text-xs cursor-pointer capitalize"
              onClick={() => setViewFilter(tab)}
            >
              {tab === "all" ? "All (Mapped & Unmapped)" : tab === "mapped" ? `Mapped (${data?.mappings.length ?? 0})` : `Unmapped (${data?.unmappedBoqProjects.length ?? 0})`}
            </Button>
          ))}
        </div>
        <div className="relative w-full sm:w-72">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Search BOQ or Zoho project..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-8 pl-8 text-xs bg-background"
          />
        </div>
      </div>

      {/* Mapped Projects Table */}
      {(viewFilter === "all" || viewFilter === "mapped") && (
        <Card className="border border-border shadow-none overflow-hidden">
          <div className="px-4 py-2.5 bg-muted/40 border-b border-border flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
              Mapped Projects ({filteredMappings.length})
            </h3>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/20">
                  <TableHead className="text-xs">BOQ Project Name</TableHead>
                  <TableHead className="text-xs">Zoho Books Project Name</TableHead>
                  <TableHead className="text-xs">Status</TableHead>
                  <TableHead className="text-xs">Mapped By</TableHead>
                  <TableHead className="text-xs">Mapped Date</TableHead>
                  {isAdmin && <TableHead className="text-xs text-right">Actions</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredMappings.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={isAdmin ? 6 : 5} className="text-center py-8 text-xs text-muted-foreground">
                      No mapped projects found. Use the form above to map a BOQ project to a Zoho Books project.
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredMappings.map((m) => (
                    <TableRow key={m.boqProjectId} className="text-xs">
                      <TableCell>
                        <div className="font-semibold text-foreground">{m.boqProjectName}</div>
                        <div className="text-[11px] text-muted-foreground">{m.client || "-"}</div>
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-foreground">{m.zohoProjectName}</div>
                        <div className="text-[10px] text-muted-foreground">ID: {m.zohoProjectId}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-[10px] bg-emerald-50 text-emerald-700 border-emerald-200">
                          Mapped
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{m.mappedBy}</TableCell>
                      <TableCell className="text-muted-foreground whitespace-nowrap">
                        {m.mappedAt ? new Date(m.mappedAt).toLocaleDateString("en-IN") : "-"}
                      </TableCell>
                      {isAdmin && (
                        <TableCell className="text-right whitespace-nowrap">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs cursor-pointer"
                            onClick={() => {
                              setEditTarget(m);
                              setEditZohoId(m.zohoProjectId);
                            }}
                          >
                            <Edit3 className="h-3.5 w-3.5 mr-1" /> Edit
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-rose-600 hover:text-rose-700 cursor-pointer"
                            onClick={() => handleDeleteMapping(m.boqProjectId, m.boqProjectName)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </Card>
      )}

      {/* Unmapped BOQ Projects List */}
      {(viewFilter === "all" || viewFilter === "unmapped") && (
        <Card className="border border-border shadow-none overflow-hidden">
          <div className="px-4 py-2.5 bg-muted/40 border-b border-border">
            <h3 className="text-xs font-bold uppercase tracking-wider text-foreground">
              Unmapped BOQ Projects ({filteredUnmappedBoq.length})
            </h3>
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/20">
                  <TableHead className="text-xs">BOQ Project Name</TableHead>
                  <TableHead className="text-xs">Client</TableHead>
                  <TableHead className="text-xs">Mapping Status</TableHead>
                  {isAdmin && <TableHead className="text-xs text-right">Quick Select</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredUnmappedBoq.slice(0, 100).map((p) => (
                  <TableRow key={p.boqProjectId} className="text-xs">
                    <TableCell className="font-medium">{p.boqProjectName}</TableCell>
                    <TableCell className="text-muted-foreground">{p.client || "-"}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className="text-[10px] bg-amber-50 text-amber-700 border-amber-200 gap-1">
                        <Unlink className="h-3 w-3" /> Unmapped
                      </Badge>
                    </TableCell>
                    {isAdmin && (
                      <TableCell className="text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs cursor-pointer"
                          onClick={() => {
                            setSelectedBoqId(p.boqProjectId);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                        >
                          Map Now
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Card>
      )}

      {/* Edit Mapping Modal */}
      <Dialog open={Boolean(editTarget)} onOpenChange={(o) => !o && setEditTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">Change Project Mapping</DialogTitle>
            <DialogDescription className="text-xs">
              BOQ Project: <strong>{editTarget?.boqProjectName}</strong>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <label className="text-xs font-semibold block">Select Zoho Books Project</label>
            <SearchablePicker
              placeholder="Choose Zoho project..."
              value={editZohoId}
              options={(data?.zohoProjects || []).map((z) => ({
                id: z.zohoProjectId,
                label: z.projectName,
                sub: z.customerName,
                disabled: mappedZohoSet.has(z.zohoProjectId) && z.zohoProjectId !== editTarget?.zohoProjectId,
              }))}
              onSelect={setEditZohoId}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setEditTarget(null)}>Cancel</Button>
            <Button
              size="sm"
              disabled={saving || !editZohoId}
              onClick={() => handleSaveMapping(editTarget.boqProjectId, editZohoId, false)}
            >
              {saving ? "Updating..." : "Update Mapping"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
