import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { orgApi } from "@/lib/orgApi";
import {
  ORG_ROLE_LABELS,
  PLAN_ORDER,
  type BillingCycle,
  type LiveFeatureKey,
  type OrgRole,
  type PlanDefinition,
  type PlanId,
} from "@shared/plans";
import type { OrgMe } from "./OrgApp";

type PlanItem = PlanDefinition & { allowedRoles: OrgRole[] };

const formatCap = (n: number | null, suffix = "") => (n === null ? "Unlimited" : `${n.toLocaleString("en-IN")}${suffix}`);

const formatStorage = (mb: number | null) => {
  if (mb === null) return "Unlimited";
  if (mb >= 1024) return `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB`;
  return `${mb} MB`;
};

const FEATURE_LABELS: Record<LiveFeatureKey, string> = {
  allEstimators: "All Estimators",
  masterCatalogReadOnly: "Master Catalog (Read-only)",
  boqBuilder: "BOM / BOQ Builder",
  dashboard: "Dashboard",
  userManual: "User Manual",
  pdfExportWatermarked: "Watermarked PDF Export",
  basicProductEdit: "Basic Product Edit",
  pdfExportClean: "Clean PDF Export",
  excelExport: "Excel / CSV Export",
  companyBranding: "Company Branding",
  createOwnMaterials: "Create Own Materials",
  manageShops: "Manage Shops",
  createProduct: "Create Products",
  createCategories: "Create Categories & Subcategories",
  manageMaterials: "Manage Materials",
  manageCategories: "Manage Categories",
  rateSuggestions: "Rate Suggestions",
  versionHistoryBasic: "Version History",
  projectDocuments: "Project Documents",
  emailNotifications: "Email Notifications",
  sketchToBoq: "Sketch-to-BOQ",
  allRoles: "All Staff Roles",
  approvals: "BOM / BOQ / Proposal Approvals",
  productWorkflow: "Product Approval Workflow",
  bulkMaterialUpload: "Bulk Material Upload",
  vendorCategories: "Vendor Categories",
  purchaseOrders: "Purchase Orders (PO)",
  poRequests: "PO Requests",
  poBudgetTracker: "PO Budget Tracker",
  deliveryTracker: "Delivery Tracker",
  supplierPortal: "Supplier Portal",
  formBuilderQuotes: "Form Builder & Quotes",
  versionCompare: "Version Compare",
  projectCompare: "Project Compare",
  siteReports: "Site Reports",
  archiveTrash: "Archive & Trash",
  materialPriceHistory: "Material Price History",
  voiceAssistant: "AI Voice Assistant",
  zohoSync: "Zoho Books Sync",
  pmsSync: "Time88 / PMS Sync",
  tenders: "Tender Management",
  accessControl: "Role & Access Control",
  activityLog: "Activity / Audit Log",
  rateChangeHistory: "Rate Change History",
  whiteLabelReports: "White-label Reports",
  sso: "Single Sign-On (SSO)",
  dedicatedSupport: "Dedicated Support",
};

const MODULE_HIGHLIGHTS: { key: LiveFeatureKey; label: string }[] = [
  { key: "boqBuilder", label: "BOM / BOQ Builder & Estimators" },
  { key: "excelExport", label: "Excel / CSV & Clean PDF Export" },
  { key: "createOwnMaterials", label: "Own Materials Management" },
  { key: "createCategories", label: "Categories & Subcategories" },
  { key: "createProduct", label: "Products Management" },
  { key: "manageShops", label: "Shops Management" },
  { key: "sketchToBoq", label: "Sketch-to-BOQ" },
  { key: "purchaseOrders", label: "Purchase Orders & PO Requests" },
  { key: "siteReports", label: "Site Reports & Comparisons" },
  { key: "archiveTrash", label: "Archive & Trash" },
  { key: "zohoSync", label: "Zoho Books & Time88 PMS Sync" },
  { key: "tenders", label: "Tenders, Access Control & Audit Log" },
];

export default function OrgPlan({ me, onChange }: { me: OrgMe; onChange: () => void }) {
  const { toast } = useToast();
  const [plans, setPlans] = useState<PlanItem[] | null>(null);
  const [cycle, setCycle] = useState<BillingCycle>(me.billingCycle || "monthly");
  const [submitting, setSubmitting] = useState<PlanId | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  useEffect(() => {
    orgApi<{ plans: PlanItem[] }>("plans")
      .then((data) => setPlans(data.plans))
      .catch((err) => toast({ title: "Error", description: err.message, variant: "destructive" }));
  }, [toast]);

  const hasPending = me.latestRequest?.status === "pending";
  const currentRank = PLAN_ORDER.indexOf(me.planId);
  const isAdmin = me.role === "admin";

  const requestPlanChange = async (planId: PlanId, planName: string, direction: "upgrade" | "downgrade" | "cycle") => {
    if (
      direction === "downgrade" &&
      !window.confirm(
        `Request downgrade from ${me.planName} to ${planName} (${cycle})? Existing data is kept, but higher-tier modules and new additions above the ${planName} limit will be restricted once approved.`,
      )
    ) {
      return;
    }
    setSubmitting(planId);
    try {
      await orgApi("plan-request", { planId, billingCycle: cycle });
      toast({
        title:
          direction === "downgrade"
            ? "Downgrade request submitted"
            : direction === "cycle"
              ? "Billing cycle request submitted"
              : "Upgrade request submitted",
        description: "Your current plan remains active until an administrator approves your request.",
      });
      onChange();
    } catch (err: any) {
      toast({ title: "Request failed", description: err.message, variant: "destructive" });
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold">Plan & Usage</h1>
          <p className="text-sm text-muted-foreground">
            Current plan: <strong>{me.planName}</strong> ({me.billingCycle}) · Status: {me.subscriptionStatus}
          </p>
        </div>
        <div className="inline-flex rounded-lg border bg-white p-1">
          {(["monthly", "annual"] as const).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setCycle(option)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium capitalize ${
                cycle === option ? "bg-blue-600 text-white" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {option}
            </button>
          ))}
        </div>
      </div>

      {me.latestRequest && (
        <div
          className={`rounded-lg border p-4 text-sm ${
            me.latestRequest.status === "pending"
              ? "border-amber-300 bg-amber-50 text-amber-950"
              : me.latestRequest.status === "approved"
                ? "border-green-300 bg-green-50 text-green-950"
                : "border-red-300 bg-red-50 text-red-950"
          }`}
        >
          <p className="font-semibold">
            Latest plan request: {me.latestRequest.requestedPlanName} ({me.latestRequest.requestedBillingCycle}) —{" "}
            <span className="uppercase">{me.latestRequest.status}</span>
          </p>
          {me.latestRequest.status === "pending" && (
            <p className="mt-1">Only one pending plan request can be active at a time.</p>
          )}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Current Usage ({me.usage.usagePeriod})</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Projects</p>
            <p className="text-xl font-bold">
              {me.usage.projects} / {formatCap(me.limits.activeProjects)}
            </p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Staff Users</p>
            <p className="text-xl font-bold">
              {me.usage.staffUsers} / {formatCap(me.limits.staffUsers)}
            </p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Sketch Plans</p>
            <p className="text-xl font-bold">
              {me.usage.sketchPlans} / {formatCap(me.limits.sketchPlansPerMonth)}
            </p>
          </div>
          <div className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">Voice Queries</p>
            <p className="text-xl font-bold">
              {me.usage.voiceQueries} / {formatCap(me.limits.voiceQueriesPerMonth)}
            </p>
          </div>
        </CardContent>
      </Card>

      {!plans ? (
        <p className="text-muted-foreground">Loading plans...</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {plans.map((plan) => {
            const rank = PLAN_ORDER.indexOf(plan.id);
            const isCurrent = plan.id === me.planId;
            const isSamePlanAndCycle = isCurrent && cycle === me.billingCycle;
            const isDowngrade = rank < currentRank;
            const direction: "upgrade" | "downgrade" | "cycle" = isDowngrade
              ? "downgrade"
              : isCurrent
                ? "cycle"
                : "upgrade";
            const isPendingThis = hasPending && me.latestRequest?.requestedPlanId === plan.id;
            const price = cycle === "annual" ? plan.annualMonthlyPrice : plan.monthlyPrice;
            const showAllFeatures = !!expanded[plan.id];

            const limitRows: [string, string][] = [
              ["Projects", formatCap(plan.limits.activeProjects)],
              ["Staff Users", formatCap(plan.limits.staffUsers)],
              [
                "Sketch Plans",
                plan.id === "free"
                  ? `${formatCap(plan.limits.sketchPlansPerMonth)} total`
                  : formatCap(plan.limits.sketchPlansPerMonth, "/mo"),
              ],
              ["Own Materials", formatCap(plan.limits.ownMaterials)],
              ["Categories & Subcategories", plan.limits.categories === 0 ? "Not included" : formatCap(plan.limits.categories)],
              ["Products", formatCap(plan.limits.products)],
              ["Shops", plan.limits.shops === 0 ? "Not included" : formatCap(plan.limits.shops)],
              ["Storage", formatStorage(plan.limits.storageMb)],
              [
                "Voice Queries",
                plan.limits.voiceQueriesPerMonth === 0
                  ? "Not included"
                  : formatCap(plan.limits.voiceQueriesPerMonth, "/mo"),
              ],
              ["History Retention", formatCap(plan.limits.historyRetentionDays, " days")],
            ];

            return (
              <Card key={plan.id} className={`flex flex-col ${isCurrent ? "border-blue-600 shadow-sm" : ""}`}>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>{plan.name}</CardTitle>
                    {isCurrent && <Badge>Current</Badge>}
                    {isPendingThis && <Badge variant="secondary">Pending</Badge>}
                  </div>
                  <CardDescription>
                    {price === null
                      ? "Custom pricing"
                      : price === 0
                        ? "₹0 / month"
                        : `₹${price.toLocaleString("en-IN")} / mo${cycle === "annual" ? " (billed annually)" : ""}`}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex-1 space-y-4 text-sm">
                  <div className="space-y-1.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Limits</p>
                    {limitRows.map(([label, val]) => (
                      <div key={label} className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-slate-600">{label}</span>
                        <span className={val === "Not included" ? "text-muted-foreground" : "font-semibold text-slate-900"}>
                          {val}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="border-t pt-3">
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Allowed Roles
                    </p>
                    <p className="text-xs text-slate-700">
                      {plan.roles === "all"
                        ? "All staff roles"
                        : plan.allowedRoles.map((r) => ORG_ROLE_LABELS[r] ?? r).join(", ")}
                    </p>
                  </div>

                  <div className="space-y-1.5 border-t pt-3">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Modules & Features ({plan.liveFeatures.length})
                    </p>
                    {MODULE_HIGHLIGHTS.map(({ key, label }) => {
                      const included = plan.liveFeatures.includes(key);
                      return (
                        <div key={key} className="flex items-center gap-2 text-xs">
                          {included ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-green-600" />
                          ) : (
                            <X className="h-3.5 w-3.5 shrink-0 text-slate-300" />
                          )}
                          <span className={included ? "text-slate-800" : "text-slate-400"}>{label}</span>
                        </div>
                      );
                    })}

                    <button
                      type="button"
                      onClick={() => setExpanded((prev) => ({ ...prev, [plan.id]: !prev[plan.id] }))}
                      className="pt-1 text-xs font-medium text-blue-600 hover:underline"
                    >
                      {showAllFeatures ? "Hide full feature list" : `View all ${plan.liveFeatures.length} included features`}
                    </button>

                    {showAllFeatures && (
                      <ul className="mt-2 space-y-1 rounded-md bg-slate-50 p-2 text-[11px] text-slate-700">
                        {plan.liveFeatures.map((feature) => (
                          <li key={feature} className="flex items-center gap-1.5">
                            <Check className="h-3 w-3 shrink-0 text-green-600" />
                            <span>{FEATURE_LABELS[feature] ?? feature}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </CardContent>
                <CardFooter>
                  {isSamePlanAndCycle ? (
                    <Button className="w-full" variant="outline" disabled>
                      Current Plan
                    </Button>
                  ) : (
                    <Button
                      className="w-full"
                      variant={isDowngrade ? "outline" : "default"}
                      disabled={!isAdmin || hasPending || submitting !== null}
                      onClick={() => requestPlanChange(plan.id, plan.name, direction)}
                    >
                      {submitting === plan.id
                        ? "Submitting..."
                        : isPendingThis
                          ? "Request Pending"
                          : hasPending
                            ? "Pending Request Active"
                            : !isAdmin
                              ? "Admin Only"
                              : isDowngrade
                                ? `Downgrade to ${plan.name}`
                                : direction === "cycle"
                                  ? `Switch to ${cycle}`
                                  : `Request ${plan.name}`}
                    </Button>
                  )}
                </CardFooter>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
