import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { companyApi, COMPANY_TOKEN_KEY } from "@/lib/companyApi";
import { COMPANY_PLANS, findCompanyPlan } from "@shared/companyPlans";

type Company = {
  companyName: string;
  adminName: string;
  email: string;
  planId: string;
  trialEndsAt: string | null;
  requestedPlanId: string | null;
};

export default function CompanyHome() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [company, setCompany] = useState<Company | null>(null);
  const [error, setError] = useState("");

  const logout = () => {
    localStorage.removeItem(COMPANY_TOKEN_KEY);
    setLocation("/login");
  };

  useEffect(() => {
    companyApi("me")
      .then((data) => setCompany(data.company))
      .catch((err) => (err.status === 401 ? logout() : setError(err.message)));
  }, []);

  const requestPlan = async (planId: string) => {
    try {
      const data = await companyApi("plan-request", { planId });
      setCompany(data.company);
      toast({ title: "Request recorded", description: "Your current plan stays until the change is approved." });
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    }
  };

  if (!company) return <p className="p-8 text-center">{error || "Loading..."}</p>;

  const plan = findCompanyPlan(company.planId);
  const trialEnd = company.trialEndsAt ? new Date(company.trialEndsAt) : null;

  return (
    <div className="min-h-screen bg-slate-50 p-4 sm:p-8">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">{company.companyName}</h1>
            <p className="text-muted-foreground">{company.adminName} · {company.email}</p>
          </div>
          <Button variant="outline" onClick={logout}>Logout</Button>
        </div>

        <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm">
          <p className="font-semibold">Current plan: {plan?.name ?? company.planId}</p>
          {trialEnd && (
            <p>{trialEnd > new Date() ? "Trial ends on" : "Trial ended on"} {trialEnd.toLocaleDateString()}</p>
          )}
          <p className="mt-1 text-slate-600">BOQ modules are not yet open for new companies.</p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          {COMPANY_PLANS.map((item) => {
            const current = item.id === company.planId;
            const requested = item.id === company.requestedPlanId;
            return (
              <Card key={item.id} className={current ? "border-primary" : ""}>
                <CardHeader>
                  <CardTitle>{item.name}</CardTitle>
                  <CardDescription>{item.description}</CardDescription>
                </CardHeader>
                <CardContent className="text-3xl font-bold">{item.price}</CardContent>
                <CardFooter>
                  <Button className="w-full" disabled={current || requested} onClick={() => requestPlan(item.id)}>
                    {current ? "Current plan" : requested ? "Requested" : "Request this plan"}
                  </Button>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      </div>
    </div>
  );
}