// Subscription plans for companies registered through /register-company.
// Existing BOQ users are not on any of these plans and are never checked against them.
export type PlanId = "free" | "starter" | "business" | "enterprise";
export type BillingCycle = "monthly" | "annual";

export const ORG_ALL_ROLES = [
  "admin",
  "user",
  "pre_sales",
  "contractor",
  "purchase_team",
  "software_team",
  "site_engineer",
  "finance_team",
  "product_manager",
] as const;

export type OrgRole = (typeof ORG_ALL_ROLES)[number];

export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  admin: "Company Admin",
  user: "Estimator / Designer",
  pre_sales: "Pre-Sales",
  contractor: "Contractor",
  purchase_team: "Purchase Team",
  software_team: "Software Team",
  site_engineer: "Site Engineer",
  finance_team: "Finance Team",
  product_manager: "Product Manager",
};

const freeFeatures = [
  "allEstimators", "masterCatalogReadOnly", "boqBuilder", "dashboard", "userManual",
  "pdfExportWatermarked", "basicProductEdit",
] as const;

const starterAdds = [
  "pdfExportClean", "excelExport", "companyBranding", "createOwnMaterials", "manageShops",
  "createProduct", "createCategories", "manageMaterials", "manageCategories", "rateSuggestions",
  "versionHistoryBasic", "projectDocuments", "emailNotifications", "sketchToBoq",
] as const;

const businessAdds = [
  "allRoles", "approvals", "productWorkflow", "bulkMaterialUpload", "vendorCategories",
  "purchaseOrders", "poRequests", "poBudgetTracker", "deliveryTracker", "supplierPortal",
  "formBuilderQuotes", "versionCompare", "projectCompare", "siteReports", "archiveTrash",
  "materialPriceHistory", "voiceAssistant",
] as const;

const enterpriseAdds = [
  "zohoSync", "pmsSync", "tenders", "accessControl", "activityLog", "rateChangeHistory",
  "whiteLabelReports", "sso", "dedicatedSupport",
] as const;

export type LiveFeatureKey =
  | (typeof freeFeatures)[number]
  | (typeof starterAdds)[number]
  | (typeof businessAdds)[number]
  | (typeof enterpriseAdds)[number];

// null = unlimited
export interface PlanLimits {
  activeProjects: number | null;
  staffUsers: number | null;
  sketchPlansPerMonth: number | null; // on free this is a lifetime total
  storageMb: number | null;
  ownMaterials: number | null;
  shops: number | null;
  products: number | null;
  categories: number | null;
  voiceQueriesPerMonth: number | null;
  historyRetentionDays: number | null;
}

export interface PlanDefinition {
  id: PlanId;
  name: string;
  currency: "INR";
  monthlyPrice: number | null;
  annualMonthlyPrice: number | null;
  limits: PlanLimits;
  roles: readonly OrgRole[] | "all";
  liveFeatures: readonly LiveFeatureKey[];
}

const starterFeatures: LiveFeatureKey[] = [
  ...freeFeatures.filter((f) => f !== "pdfExportWatermarked"),
  ...starterAdds,
];
const businessFeatures: LiveFeatureKey[] = [...starterFeatures, ...businessAdds];

const limits = (v: (number | null)[]): PlanLimits => ({
  activeProjects: v[0], staffUsers: v[1], sketchPlansPerMonth: v[2], storageMb: v[3],
  ownMaterials: v[4], shops: v[5], products: v[6], categories: v[7],
  voiceQueriesPerMonth: v[8], historyRetentionDays: v[9],
});

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free", name: "Free", currency: "INR", monthlyPrice: 0, annualMonthlyPrice: 0,
    limits: limits([2, 2, 2, 100, 10, 0, 5, 0, 0, 30]),
    roles: ["admin", "user"], liveFeatures: freeFeatures,
  },
  starter: {
    id: "starter", name: "Starter", currency: "INR", monthlyPrice: 1999, annualMonthlyPrice: 1599,
    limits: limits([10, 5, 10, 2048, 500, 5, 50, 20, 0, 180]),
    roles: ["admin", "user", "pre_sales", "contractor"], liveFeatures: starterFeatures,
  },
  business: {
    id: "business", name: "Business", currency: "INR", monthlyPrice: 4999, annualMonthlyPrice: 3999,
    limits: limits([50, 15, 50, 20480, 5000, 25, null, null, 200, 730]),
    roles: "all", liveFeatures: businessFeatures,
  },
  enterprise: {
    id: "enterprise", name: "Enterprise", currency: "INR", monthlyPrice: null, annualMonthlyPrice: null,
    limits: limits([null, null, null, null, null, null, null, null, null, null]),
    roles: "all", liveFeatures: [...businessFeatures, ...enterpriseAdds],
  },
};

export const PLAN_ORDER: readonly PlanId[] = ["free", "starter", "business", "enterprise"];

export const isPlanId = (value: unknown): value is PlanId =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(PLANS, value);

export const isBillingCycle = (value: unknown): value is BillingCycle =>
  value === "monthly" || value === "annual";

export const isValidOrgRole = (value: unknown): value is OrgRole =>
  typeof value === "string" && (ORG_ALL_ROLES as readonly string[]).includes(value);

export const getAllowedRolesForPlan = (planId: PlanId): readonly OrgRole[] => {
  const roles = PLANS[planId].roles;
  return roles === "all" ? ORG_ALL_ROLES : roles;
};

export const planAllowsRole = (planId: PlanId, role: string): boolean =>
  isValidOrgRole(role) && getAllowedRolesForPlan(planId).includes(role);

export const planHasFeature = (planId: PlanId, feature: LiveFeatureKey) =>
  PLANS[planId].liveFeatures.includes(feature);

export const getPlanPrice = (planId: PlanId, cycle: BillingCycle) =>
  cycle === "annual" ? PLANS[planId].annualMonthlyPrice : PLANS[planId].monthlyPrice;

export const getPlanLimit = (planId: PlanId, limit: keyof PlanLimits) => PLANS[planId].limits[limit];

export const ORG_MODULE_FEATURE_MAP: Record<string, LiveFeatureKey> = {
  dashboard: "dashboard",
  project_dashboard: "dashboard",
  alerts: "emailNotifications",
  access_control: "accessControl",
  spy: "activityLog",
  create_project: "dashboard",
  create_item: "createOwnMaterials",
  create_product: "createProduct",
  create_vendor_category: "vendorCategories",
  manage_shops: "manageShops",
  manage_product: "basicProductEdit",
  manage_materials: "manageMaterials",
  manage_categories: "manageCategories",
  generate_bom: "boqBuilder",
  generate_po: "purchaseOrders",
  finalize_boq: "boqBuilder",
  sketch_plan: "sketchToBoq",
  site_management: "siteReports",
  purchase_orders: "purchaseOrders",
  delivery_tracker: "deliveryTracker",
  form_builder: "formBuilderQuotes",
  tenders: "tenders",
  raise_po_request: "poRequests",
  my_po_requests: "poRequests",
  invoices: "zohoSync",
  reports: "projectCompare",
  storage: "archiveTrash",
  support_chat: "emailNotifications",
  subscription: "dashboard",
  user_manual: "userManual",
};

export function isOrgModuleAllowed(
  orgPlan: { features: readonly LiveFeatureKey[] } | undefined,
  moduleKey: string,
): boolean {
  if (!orgPlan) return true;
  const mapped = ORG_MODULE_FEATURE_MAP[moduleKey];
  return mapped ? orgPlan.features.includes(mapped) : true;
}
