import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { orgApi, ORG_TOKEN_KEY } from "@/lib/orgApi";
import { ACTIVE_ACCOUNT_MODE_KEY } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

export default function OrgAuth({ mode }: { mode: "register" | "login" }) {
  const register = mode === "register";
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const { refreshAuthUser } = useAuth();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ companyName: "", name: "", email: "", password: "" });

  const field = (key: keyof typeof form, placeholder: string, type = "text") => (
    <Input
      type={type}
      placeholder={placeholder}
      value={form[key]}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      minLength={register && key === "password" ? 8 : undefined}
      required
    />
  );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const data = await orgApi<{ token: string }>(mode, form);
      localStorage.setItem(ORG_TOKEN_KEY, data.token);
      localStorage.setItem(ACTIVE_ACCOUNT_MODE_KEY, "org");
      window.dispatchEvent(new Event("org_auth_changed"));
      await refreshAuthUser(); // load the company user first, so /dashboard does not bounce to the home page
      setLocation("/dashboard");
    } catch (err: any) {
      toast({
        title: register ? "Registration failed" : "Login failed",
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{register ? "Register your company" : "Company login"}</CardTitle>
          <CardDescription>{register ? "You start on the Free plan." : "For registered companies."}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4">
            {register && field("companyName", "Company Name")}
            {register && field("name", "Your Name")}
            {field("email", "Email Address", "email")}
            {field("password", register ? "Password (8 characters or more)" : "Password", "password")}
            <Button type="submit" className="w-full" disabled={saving}>
              {saving ? "Please wait..." : register ? "Register Company" : "Login"}
            </Button>
            <p className="text-center text-sm">
              <Link href={register ? "/org/login" : "/register-company"} className="font-medium text-blue-600">
                {register ? "Already registered? Login" : "Register a new company"}
              </Link>
            </p>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}