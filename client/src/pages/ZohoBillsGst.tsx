import React, { useCallback, useEffect, useState } from "react";
import { useLocation, useRoute } from "wouter";
import {
  AlertTriangle,
  Archive,
  FileSpreadsheet,
  Link2,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { Layout } from "@/components/layout/Layout";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import apiFetch from "@/lib/api";
import { useData } from "@/lib/store";
import { useToast } from "@/hooks/use-toast";
import {
  MappingOverviewData,
  ProjectMappingTab,
} from "@/components/zoho-gst/ProjectMappingTab";
import { VendorBillsDownloadTab } from "@/components/zoho-gst/VendorBillsDownloadTab";
import { MonthlyGstReportsTab } from "@/components/zoho-gst/MonthlyGstReportsTab";

type ActiveTab = "bills" | "mapping" | "gst";

function normalizeTab(raw?: string | null): ActiveTab {
  if (raw === "mapping" || raw === "project-mapping") return "mapping";
  if (raw === "gst" || raw === "gst-reports") return "gst";
  return "bills";
}

export default function ZohoBillsGst() {
  const [, setLocation] = useLocation();
  const [, params] = useRoute<{ tab: string }>("/zoho-integration/:tab");
  const { user } = useData();
  const { toast } = useToast();

  const isAdmin = user?.role === "admin";
  const isAdminOrSoftware =
    user?.role === "admin" || user?.role === "software_team";

  const activeTab: ActiveTab = normalizeTab(params?.tab);

  const [mappingData, setMappingData] = useState<MappingOverviewData | null>(
    null
  );
  const [loadingMapping, setLoadingMapping] = useState(false);

  const loadMappings = useCallback(
    async (refresh = false) => {
      if (!isAdminOrSoftware) return;
      setLoadingMapping(true);
      try {
        const res = await apiFetch(
          `/api/zoho-vendor-bills-gst/projects/mapping${
            refresh ? "?refresh=1" : ""
          }`
        );
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json?.error || "Failed to load Zoho project mappings");
        }
        setMappingData(json);
      } catch (err: any) {
        toast({
          title: "Error loading Zoho integration data",
          description: err?.message || "Could not connect to Zoho Books API",
          variant: "destructive",
        });
      } finally {
        setLoadingMapping(false);
      }
    },
    [isAdminOrSoftware, toast]
  );

  useEffect(() => {
    loadMappings(false);
  }, [loadMappings]);

  const handleTabChange = (val: string) => {
    const next = normalizeTab(val);
    if (next === "bills") {
      setLocation("/zoho-integration");
    } else {
      setLocation(`/zoho-integration/${next}`);
    }
  };

  if (!isAdminOrSoftware) {
    return (
      <Layout>
        <div className="max-w-lg mx-auto my-20 p-8 border rounded-xl bg-white text-center space-y-3 shadow-sm">
          <ShieldAlert className="h-10 w-10 text-destructive mx-auto" />
          <h2 className="text-lg font-semibold">Access Restricted</h2>
          <p className="text-sm text-muted-foreground">
            Zoho Books Vendor Bills &amp; Monthly GST Reports are accessible only
            to Admin and Software Team users.
          </p>
          <Button variant="outline" onClick={() => setLocation("/")}>
            Go to Dashboard
          </Button>
        </div>
      </Layout>
    );
  }

  const mappedCount = mappingData?.mappings?.length || 0;
  const boqCount = mappingData?.boqProjects?.length || 0;

  return (
    <Layout>
      <div className="max-w-7xl mx-auto p-4 md:p-6 space-y-5">
        {/* Module Header */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 pb-4 border-b">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">
                Zoho Books — Vendor Bills &amp; GST Reports
              </h1>
              <Badge variant="outline" className="text-[11px] font-medium">
                Read-Only Zoho Sync
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground mt-1">
              Map BOQ projects to Zoho Books projects, bulk-download original
              vendor bill attachments, and generate monthly Indian GST filing
              working reports.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => loadMappings(true)}
              disabled={loadingMapping}
              className="gap-1.5"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingMapping ? "animate-spin" : ""}`}
              />
              Refresh Zoho Projects
            </Button>
          </div>
        </div>

        {mappingData?.zohoWarning && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold">Zoho Books OAuth Scope / Permission Required</p>
              <p>{mappingData.zohoWarning}</p>
            </div>
          </div>
        )}

        {/* Section Tabs */}
        <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-5">
          <TabsList className="grid w-full max-w-2xl grid-cols-3 h-auto p-1 bg-slate-100">
            <TabsTrigger
              value="bills"
              className="flex items-center gap-1.5 py-2 text-xs sm:text-sm"
            >
              <Archive className="h-4 w-4 shrink-0" />
              <span>Vendor Bills Download</span>
            </TabsTrigger>
            <TabsTrigger
              value="mapping"
              className="flex items-center gap-1.5 py-2 text-xs sm:text-sm"
            >
              <Link2 className="h-4 w-4 shrink-0" />
              <span>Project Mapping</span>
              {boqCount > 0 && (
                <Badge
                  variant="secondary"
                  className="ml-1 text-[10px] px-1.5 py-0 h-4"
                >
                  {mappedCount}/{boqCount}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="gst"
              className="flex items-center gap-1.5 py-2 text-xs sm:text-sm"
            >
              <FileSpreadsheet className="h-4 w-4 shrink-0" />
              <span>GST Reports &amp; Filing</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="bills" className="mt-0">
            <VendorBillsDownloadTab
              mappingData={mappingData}
              onGoToMapping={() => handleTabChange("mapping")}
            />
          </TabsContent>

          <TabsContent value="mapping" className="mt-0">
            <ProjectMappingTab
              data={mappingData}
              loading={loadingMapping}
              isAdmin={isAdmin}
              onRefresh={() => loadMappings(true)}
            />
          </TabsContent>

          <TabsContent value="gst" className="mt-0">
            <MonthlyGstReportsTab />
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
