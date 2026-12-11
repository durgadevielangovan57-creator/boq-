import { useCallback, useEffect, useState } from "react";
import { useLocation } from "wouter";
import NotFound from "@/pages/not-found";
import { Layout } from "@/components/layout/Layout";
import { useAuth } from "@/lib/auth-context";
import { ACTIVE_ACCOUNT_MODE_KEY } from "@/lib/api";
import { orgApi, ORG_TOKEN_KEY } from "@/lib/orgApi";
import type { BillingCycle, LiveFeatureKey, OrgRole, PlanId, PlanLimits } from "@shared/plans";
import OrgAuth from "./OrgAuth";
import OrgTeam from "./OrgTeam";
import OrgPlan from "./OrgPlan";
import OrgZoho from "./OrgZoho";

export type OrgLatestRequest = {
  requestedPlanId: PlanId;
  requestedPlanName: string;
  requestedBillingCycle: BillingCycle;
  status: "pending" | "approved" | "rejected";
  requestedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
};

export type OrgMe = {
  userId: number;
  name: string;
  email: string;
  role: OrgRole;
  organizationId: number;
  companyName: string;
  planId: PlanId;
  planName: string;
  billingCycle: BillingCycle;
  subscriptionStatus: string;
  currentPeriodStart: string;
  currentPeriodEnd: string | null;
  limits: PlanLimits;
  allowedRoles: OrgRole[];
  features: LiveFeatureKey[];
  usage: {
    projects: number;
    staffUsers: number;
    sketchPlans: number;
    voiceQueries: number;
    categories: number;
    shops: number;
    materials: number;
    products: number;
    usagePeriod: string;
  };
  projectCount: number;
  staffCount: number;
  projectValue: number;
  latestRequest: OrgLatestRequest | null;
};

function CompanyPageWrapper({ page }: { page: "team" | "plan" | "zoho" }) {
  const [, setLocation] = useLocation();
  const { refreshAuthUser } = useAuth();
  const [me, setMe] = useState<OrgMe | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    orgApi<OrgMe>("me")
      .then((data) => {
        setMe(data);
        setError("");
      })
      .catch((err) => {
        if (err.status === 401) {
          localStorage.removeItem(ORG_TOKEN_KEY);
          localStorage.removeItem(ACTIVE_ACCOUNT_MODE_KEY);
          setLocation("/org/login");
        } else {
          setError(err.message);
        }
      });
  }, [setLocation]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const handleChanged = () => {
    refresh();
    void refreshAuthUser();
  };

  return (
    <Layout>
      {!me ? (
        <p className="p-8 text-center">{error || "Loading..."}</p>
      ) : page === "team" ? (
        <OrgTeam me={me} onChange={handleChanged} />
      ) : page === "zoho" ? (
        <OrgZoho me={me} onChange={handleChanged} />
      ) : (
        <OrgPlan me={me} onChange={handleChanged} />
      )}
    </Layout>
  );
}

// Entry / company routes exist only when subscriptions are enabled on the server.
export default function OrgApp() {
  const [location, setLocation] = useLocation();
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    orgApi<{ enabled: boolean }>("config")
      .then((data) => setEnabled(data.enabled === true))
      .catch(() => setEnabled(false));
  }, []);

  useEffect(() => {
    if (enabled !== true) return;
    if (location === "/org") {
      setLocation("/dashboard");
    } else if (location === "/org/projects") {
      setLocation("/create-project");
    }
  }, [enabled, location, setLocation]);

  if (enabled === null) return null;
  if (!enabled) return <NotFound />;
  if (location === "/register-company") return <OrgAuth mode="register" />;
  if (location === "/org/login") return <OrgAuth mode="login" />;
  if (location === "/org/team") return <CompanyPageWrapper page="team" />;
  if (location === "/org/plan") return <CompanyPageWrapper page="plan" />;
  if (location === "/org/zoho") return <CompanyPageWrapper page="zoho" />;
  return null;
}