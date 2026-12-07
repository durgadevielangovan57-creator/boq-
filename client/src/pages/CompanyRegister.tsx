import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";
import { companyApi, COMPANY_TOKEN_KEY } from "@/lib/companyApi";
import { cn } from "@/lib/utils";
import { COMPANY_PLANS } from "@shared/companyPlans";

export default function CompanyRegister() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ companyName: "", adminName: "", email: "", password: "" });
  const [planId, setPlanId] = useState<string>(() => {
    const requested = new URLSearchParams(window.location.search).get("plan");
    return COMPANY_PLANS.find((p) => p.id === requested)?.id ?? "free";
  });

  const field = (key: keyof typeof form, placeholder: string, type = "text") => (
    <Input
      type={type}
      placeholder={placeholder}
      value={form[key]}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      minLength={key === "password" ? 8 : undefined}
      required
    />
  );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const data = await companyApi("register", { ...form, planId });
      localStorage.setItem(COMPANY_TOKEN_KEY, data.token);
      setLocation("/company");
    } catch (err: any) {
      toast({ title: "Registration failed", description: err.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Register your company</CardTitle>
          <CardDescription>No payment is collected during registration.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4">
            {field("companyName", "Company Name")}
            {field("adminName", "Your Name")}
            {field("email", "Email Address", "email")}
            {field("password", "Password (8 characters or more)", "password")}
            <div className="space-y-2">
              <Label>Choose a plan</Label>
              <RadioGroup value={planId} onValueChange={setPlanId} className="grid sm:grid-cols-2 gap-3">
                {COMPANY_PLANS.map((plan) => (
                  <label
                    key={plan.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-xl border p-3",
                      planId === plan.id ? "border-primary bg-primary/5" : "border-slate-200",
                    )}
                  >
                    <RadioGroupItem value={plan.id} className="mt-1" />
                    <span>
                      <span className="block font-semibold">{plan.name}</span>
                      <span className="block text-sm">{plan.price}</span>
                      <span className="block text-xs text-muted-foreground">
                        {plan.trialDays ? `${plan.trialDays}-day trial` : plan.description}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </div>
            <Button type="submit" className="w-full" disabled={saving}>
              {saving ? "Registering..." : "Register Company"}
            </Button>
            <p className="text-center text-sm text-slate-600">
              Already registered? <Link href="/login" className="text-blue-600 font-medium">Login</Link>
            </p>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}