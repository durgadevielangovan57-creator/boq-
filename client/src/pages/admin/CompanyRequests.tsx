import { useEffect, useState } from "react";
import { Layout } from "@/components/layout/Layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth-context";
import { findCompanyPlan } from "@shared/companyPlans";

type PlanRequest = {
  id: string;
  companyName: string;
  adminName: string;
  email: string;
  planId: string;
  requestedPlanId: string;
};

export default function CompanyRequests() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [requests, setRequests] = useState<PlanRequest[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`/api/admin/company-requests${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${localStorage.getItem("authToken")}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Request failed");
    return data;
  };

  const load = () =>
    call("")
      .then((data) => {
        setRequests(data.requests);
        setError("");
      })
      .catch((err) => setError(err.message));

  useEffect(() => {
    load();
  }, []);

  const decide = async (item: PlanRequest, action: "approve" | "reject") => {
    const planName = findCompanyPlan(item.requestedPlanId)?.name ?? item.requestedPlanId;
    if (!window.confirm(`${action === "approve" ? "Approve" : "Reject"} the ${planName} plan for ${item.companyName}?`)) return;
    setBusy(true);
    try {
      await call(`/${item.id}/${action}`, { planId: item.requestedPlanId });
      toast({ title: action === "approve" ? "Approved" : "Rejected", description: item.companyName });
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      await load();
      setBusy(false);
    }
  };

  const planName = (id: string) => findCompanyPlan(id)?.name ?? id;

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-3xl font-bold">Company Plan Requests</h1>
          <Button variant="outline" onClick={load}>Refresh</Button>
        </div>

        {user && user.role !== "admin" ? (
          <p className="text-muted-foreground">Only an admin can view this page.</p>
        ) : error ? (
          <p className="text-red-600">{error}</p>
        ) : !requests ? (
          <p className="text-muted-foreground">Loading...</p>
        ) : requests.length === 0 ? (
          <p className="text-muted-foreground">No pending requests.</p>
        ) : (
          requests.map((item) => (
            <Card key={item.id}>
              <CardContent className="flex flex-wrap items-center justify-between gap-4 p-4">
                <div>
                  <p className="font-semibold">{item.companyName}</p>
                  <p className="text-sm text-muted-foreground">{item.adminName} · {item.email}</p>
                  <p className="text-sm">{planName(item.planId)} → <strong>{planName(item.requestedPlanId)}</strong></p>
                </div>
                <div className="flex gap-2">
                  <Button disabled={busy} onClick={() => decide(item, "approve")}>Approve</Button>
                  <Button disabled={busy} variant="outline" onClick={() => decide(item, "reject")}>Reject</Button>
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </Layout>
  );
}