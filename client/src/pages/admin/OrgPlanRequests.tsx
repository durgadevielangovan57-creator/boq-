import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Layout } from "@/components/layout/Layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { PLANS, PLAN_ORDER, isPlanId } from "@shared/plans";

type OrgPlanRequestRow = {
  id: number;
  companyName: string;
  adminName: string | null;
  adminEmail: string | null;
  planId: string;
  billingCycle: string;
  requestedPlanId: string;
  requestedBillingCycle: string | null;
  requestStatus: "pending" | "approved" | "rejected";
  requestedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  projectCount: number;
  staffCount: number;
};

const planName = (id: string | null) => (id && isPlanId(id) ? PLANS[id].name : id ?? "-");

const getRequestTypeLabel = (fromId: string, toId: string) => {
  const fromRank = isPlanId(fromId) ? PLAN_ORDER.indexOf(fromId) : -1;
  const toRank = isPlanId(toId) ? PLAN_ORDER.indexOf(toId) : -1;
  if (fromRank >= 0 && toRank >= 0) {
    if (toRank < fromRank) return "Downgrade";
    if (toRank === fromRank) return "Cycle Change";
  }
  return "Upgrade";
};

export default function OrgPlanRequests() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [requests, setRequests] = useState<OrgPlanRequestRow[] | null>(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);

  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`/api/org/superadmin/requests${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${localStorage.getItem("authToken") ?? ""}`,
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

  const decide = async (item: OrgPlanRequestRow, action: "approve" | "reject") => {
    const label = `${planName(item.requestedPlanId)} (${item.requestedBillingCycle || "monthly"})`;
    if (!window.confirm(`${action === "approve" ? "Approve" : "Reject"} ${label} for ${item.companyName}?`)) return;
    setBusyId(item.id);
    try {
      await call(`/${item.id}/${action}`, { planId: item.requestedPlanId });
      toast({
        title: action === "approve" ? "Request approved" : "Request rejected",
        description: item.companyName,
      });
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      await load();
      setBusyId(null);
    }
  };

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Organization Plan Requests</h1>
            <p className="text-sm text-muted-foreground">Super-admin review for registered company upgrade and downgrade requests.</p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setLocation("/admin/org-data")}>Assign Data</Button>
            <Button variant="outline" onClick={load}>Refresh</Button>
          </div>
        </div>

        {error ? (
          <p className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
        ) : !requests ? (
          <p className="text-muted-foreground">Loading...</p>
        ) : requests.length === 0 ? (
          <p className="text-muted-foreground">No plan requests yet.</p>
        ) : (
          requests.map((item) => (
            <Card key={item.id}>
              <CardContent className="flex flex-wrap items-center justify-between gap-4 p-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <p className="font-semibold">{item.companyName}</p>
                    <Badge variant="outline">
                      {getRequestTypeLabel(item.planId, item.requestedPlanId)}
                    </Badge>
                    <Badge
                      variant={
                        item.requestStatus === "pending"
                          ? "secondary"
                          : item.requestStatus === "approved"
                            ? "default"
                            : "destructive"
                      }
                    >
                      {item.requestStatus}
                    </Badge>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {item.adminName || "Admin"} · {item.adminEmail || "-"} · {item.projectCount} projects · {item.staffCount} staff
                  </p>
                  <p className="text-sm">
                    {planName(item.planId)} → <strong>{planName(item.requestedPlanId)}</strong> ({item.requestedBillingCycle || "monthly"})
                  </p>
                  {item.reviewedBy && (
                    <p className="text-xs text-muted-foreground">
                      Reviewed by {item.reviewedBy}
                    </p>
                  )}
                </div>
                {item.requestStatus === "pending" && (
                  <div className="flex gap-2">
                    <Button disabled={busyId === item.id} onClick={() => decide(item, "approve")}>
                      Approve
                    </Button>
                    <Button disabled={busyId === item.id} variant="outline" onClick={() => decide(item, "reject")}>
                      Reject
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </Layout>
  );
}