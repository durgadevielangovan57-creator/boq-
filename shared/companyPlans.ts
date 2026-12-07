// Plans offered to newly registered companies. Edit names and prices here.
export const COMPANY_PLANS = [
  { id: "free", name: "Free", price: "$0", description: "For personal use", trialDays: 0 },
  { id: "pro", name: "Pro", price: "$29/mo", description: "For contractors & professionals", trialDays: 14 },
] as const;

export type CompanyPlanId = (typeof COMPANY_PLANS)[number]["id"];

export const findCompanyPlan = (id: unknown) => COMPANY_PLANS.find((plan) => plan.id === id);