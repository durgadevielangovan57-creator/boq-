import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { orgApi } from "@/lib/orgApi";
import { ORG_ROLE_LABELS, type OrgRole } from "@shared/plans";
import type { OrgMe } from "./OrgApp";

type StaffMember = {
  id: number;
  name: string;
  email: string;
  role: OrgRole;
  createdAt: string;
};

export default function OrgTeam({ me, onChange }: { me: OrgMe; onChange: () => void }) {
  const { toast } = useToast();
  const [staff, setStaff] = useState<StaffMember[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<{ name: string; email: string; password: string; role: OrgRole }>({
    name: "",
    email: "",
    password: "",
    role: "user",
  });

  const fail = (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" });
  const load = () => orgApi<{ staff: StaffMember[] }>("staff").then((data) => setStaff(data.staff)).catch(fail);

  useEffect(() => {
    load();
  }, []);

  const isAdmin = me.role === "admin";
  const limit = me.limits.staffUsers;
  const used = staff ? staff.length : me.usage.staffUsers;
  const atLimit = limit !== null && used >= limit;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await orgApi("staff", form);
      setForm({ name: "", email: "", password: "", role: "user" });
      toast({ title: "Staff member added" });
      await load();
      onChange();
    } catch (err: any) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Team</h1>
        <p className="text-sm text-muted-foreground">
          {limit === null ? `${used} staff users (Unlimited on ${me.planName})` : `${used} of ${limit} staff users used on ${me.planName} plan`}
        </p>
      </div>

      {atLimit && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
          <span>
            You have reached the maximum of {limit} staff users on the {me.planName} plan.
          </span>
          <Button asChild size="sm">
            <Link href="/org/plan">Request Upgrade</Link>
          </Button>
        </div>
      )}

      {isAdmin ? (
        <Card>
          <CardHeader>
            <CardTitle>Add Staff Member</CardTitle>
            <CardDescription>
              Allowed roles on {me.planName}: {me.allowedRoles.map((r) => ORG_ROLE_LABELS[r] ?? r).join(", ")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="staff-name">Full Name</Label>
                <Input
                  id="staff-name"
                  placeholder="Staff member name"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  required
                  disabled={atLimit}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="staff-email">Email Address</Label>
                <Input
                  id="staff-email"
                  type="email"
                  placeholder="staff@company.com"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  required
                  disabled={atLimit}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="staff-password">Initial Password</Label>
                <Input
                  id="staff-password"
                  type="password"
                  placeholder="8 characters or more"
                  minLength={8}
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  required
                  disabled={atLimit}
                />
              </div>
              <div className="space-y-1">
                <Label>Role</Label>
                <Select
                  value={form.role}
                  onValueChange={(value) => setForm({ ...form, role: value as OrgRole })}
                  disabled={atLimit}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select role" />
                  </SelectTrigger>
                  <SelectContent>
                    {me.allowedRoles.map((role) => (
                      <SelectItem key={role} value={role}>
                        {ORG_ROLE_LABELS[role] ?? role}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex justify-end sm:col-span-2">
                <Button type="submit" disabled={saving || atLimit}>
                  {saving ? "Adding..." : atLimit ? "Staff Limit Reached" : "Add Staff Member"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-lg border bg-white p-4 text-sm text-muted-foreground">
          Only a company admin can add staff members.
        </div>
      )}

      <Card>
        <CardHeader><CardTitle>Team Members</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {!staff ? (
            <p className="text-muted-foreground">Loading...</p>
          ) : (
            staff.map((member) => (
              <div key={member.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                <div>
                  <p className="font-semibold">{member.name}</p>
                  <p className="text-sm text-muted-foreground">{member.email}</p>
                </div>
                <Badge variant={member.role === "admin" ? "default" : "secondary"}>
                  {ORG_ROLE_LABELS[member.role] ?? member.role}
                </Badge>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
