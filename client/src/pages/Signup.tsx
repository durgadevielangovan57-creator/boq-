import { useState, useEffect } from "react";
import { Layout } from "@/components/layout/Layout";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EMPTY_SHOP, VendorShopFields } from "@/components/supplier/VendorShopFields";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Building2, Users, Settings, ShoppingCart, User } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { useToast } from "@/hooks/use-toast";
import { useLocation } from "wouter";
import { cn } from "@/lib/utils";
import { signupPlans } from "@/lib/plans";

/* =========================
   ROLE DEFINITIONS
========================= */
const ROLES = [
  { id: "user", label: "Client/Interior Designer", icon: User },
  { id: "admin", label: "Admin", icon: Settings },
  { id: "supplier", label: "Vendor/Manufacturer", icon: ShoppingCart },
  { id: "software_team", label: "Software Team", icon: Building2 },
  { id: "purchase_team", label: "Purchase Team", icon: Users },
  { id: "pre_sales", label: "Pre-Sales", icon: Users },
  { id: "contractor", label: "Contractor", icon: Users },
  { id: "site_engineer", label: "Site Engineer", icon: Users },
  { id: "finance_team", label: "Finance Team", icon: Users },
];

export default function Signup() {
  const { signup } = useAuth();
  const { toast } = useToast();
  const [, setLocation] = useLocation();

  const [selectedRole, setSelectedRole] = useState("user");
  // A link like /signup?plan=pro pre-selects a plan (default is Free)
  const [selectedPlan, setSelectedPlan] = useState(() => {
    const requested = new URLSearchParams(window.location.search).get("plan");
    return signupPlans.find((p) => p.name.toLowerCase() === requested)?.name ?? "Free";
  });
  const [formData, setFormData] = useState({
    email: "",
    password: "",
    fullName: "",
    mobileNumber: "",
    department: "",
    employeeCode: "",
    companyName: "",
    gstNumber: "",
    businessAddress: "",
  });

  const [confirmInfo, setConfirmInfo] = useState(false);
  const [shop, setShop] = useState(EMPTY_SHOP);
  // The shop (if any) that already carries the typed email.
  const [linkedShop, setLinkedShop] = useState<{ name: string; city?: string } | null>(null);
  const [accountExists, setAccountExists] = useState(false);
  const isVendor = selectedRole === "supplier";

  useEffect(() => {
    setLinkedShop(null);
    setAccountExists(false);
    const email = formData.email.trim();
    if (!isVendor || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch("/api/vendor-signup/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
        signal: controller.signal,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!d) return;
          setLinkedShop(d.shop);
          setAccountExists(d.accountExists);
        })
        .catch(() => { });
    }, 400);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [formData.email, isVendor]);

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!formData.email || !formData.password) {
      toast({
        title: "Error",
        description: "Please fill in all required fields",
        variant: "destructive",
      });
      return;
    }

    if (!confirmInfo) {
      toast({
        title: "Error",
        description: "Please confirm that your information is correct",
        variant: "destructive",
      });
      return;
    }

    // Basic password validation
    if (formData.password.length < 6) {
      toast({
        title: "Error",
        description: "Password must be at least 6 characters long",
        variant: "destructive",
      });
      return;
    }


    if (isVendor && !linkedShop && shop.categories.length === 0) {
      toast({ title: "Error", description: "Select at least one vendor category", variant: "destructive" });
      return;
    }
    if (isVendor && !linkedShop && !formData.mobileNumber.trim()) {
      toast({ title: "Error", description: "Mobile number is required", variant: "destructive" });
      return;
    }

    try {
      const result = await signup(
        formData.email,
        formData.password,
        selectedRole as any,
        formData.fullName,
        formData.mobileNumber,
        formData.department,
        formData.employeeCode,
        "",
        "",
        "",
        selectedPlan.toLowerCase(),
        isVendor && !linkedShop ? { ...shop, contactNumber: formData.mobileNumber } : undefined
      );

      if (isVendor) {
        toast(
          result?.linkedShop
            ? { title: "Account created", description: `You're linked to ${result.linkedShop}. Log in to continue.` }
            : { title: "Registration submitted", description: "You can log in once your shop is approved." }
        );
        setLocation("/");
        return;
      }

      toast({
        title: "Success",
        description: "Account created successfully. Please login.",
      });

      setLocation("/");
    } catch (err: any) {
      toast({
        title: "Error",
        description: err.message || "Signup failed",
        variant: "destructive",
      });
    }
  };


  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center py-12 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <h2 className="mt-6 text-center text-3xl font-extrabold text-slate-900">
          Create Account
        </h2>
        <p className="mt-2 text-center text-sm text-slate-600">
          Join the BOQ Management System
        </p>
      </div>

      <div className="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
        <Card>
          <CardHeader>
            <CardTitle>Register</CardTitle>
            <CardDescription>
              Choose your role and fill in your details
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSignup} className="space-y-6">
              <div className="space-y-2">
                <Label>What is your role?</Label>
                <Select value={selectedRole} onValueChange={setSelectedRole}>
                  <SelectTrigger className="w-full h-12 rounded-xl bg-slate-50 border-slate-200">
                    <SelectValue placeholder="Select your role" />
                  </SelectTrigger>
                  <SelectContent className="rounded-xl border-slate-200 shadow-xl max-h-[280px] overflow-y-auto">
                    {ROLES.map((role) => {
                      const Icon = role.icon;
                      return (
                        <SelectItem key={role.id} value={role.id} className="py-3 focus:bg-blue-50 focus:text-blue-700 cursor-pointer">
                          <div className="flex items-center gap-3">
                            <Icon size={18} strokeWidth={2} className="text-slate-400 group-hover:text-blue-600" />
                            <span className="font-semibold text-slate-700">{role.label}</span>
                          </div>
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    placeholder="Full Name"
                    value={formData.fullName}
                    onChange={(e) =>
                      setFormData({ ...formData, fullName: e.target.value })
                    }
                  />
                  <Input
                    placeholder="Mobile Number"
                    value={formData.mobileNumber}
                    onChange={(e) =>
                      setFormData({ ...formData, mobileNumber: e.target.value })
                    }
                  />
                </div>

                {isVendor && (
                  <p className="text-xs text-muted-foreground">
                    If the Purchase Team already added your shop, use the email you gave them.
                  </p>
                )}
                <Input
                  type="email"
                  placeholder="Email Address (Username)"
                  value={formData.email}
                  onChange={(e) =>
                    setFormData({ ...formData, email: e.target.value })
                  }
                  required
                />
                <Input
                  type="password"
                  placeholder="Password"
                  value={formData.password}
                  onChange={(e) =>
                    setFormData({ ...formData, password: e.target.value })
                  }
                  required
                />

                {/* ROLE SPECIFIC FIELDS */}
                {(selectedRole === "admin" ||
                  selectedRole === "software_team" ||
                  selectedRole === "purchase_team" ||
                  selectedRole === "finance_team") && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <Input
                        placeholder="Department"
                        value={formData.department}
                        onChange={(e) =>
                          setFormData({ ...formData, department: e.target.value })
                        }
                      />
                      <Input
                        placeholder="Employee Code"
                        value={formData.employeeCode}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            employeeCode: e.target.value,
                          })
                        }
                      />
                    </div>
                  )}

                {isVendor && accountExists && (
                  <p className="text-sm text-amber-800">
                    This email already has an account. <a href="/" className="font-semibold underline">Log in</a> instead.
                  </p>
                )}
                {isVendor && !accountExists && linkedShop && (
                  <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                    <p className="font-semibold">{linkedShop.name}{linkedShop.city ? `, ${linkedShop.city}` : ""}</p>
                    <p>Your shop is already registered. Set a password to access it.</p>
                  </div>
                )}
                {isVendor && !accountExists && !linkedShop && (
                  <VendorShopFields shop={shop} onChange={setShop} />
                )}
              </div>

              <div className="space-y-2">
                <Label>Choose a plan</Label>
                <RadioGroup
                  value={selectedPlan}
                  onValueChange={setSelectedPlan}
                  className="grid grid-cols-1 sm:grid-cols-2 gap-3"
                >
                  {signupPlans.map((plan) => (
                    <label
                      key={plan.name}
                      className={cn(
                        "flex cursor-pointer items-start gap-3 rounded-xl border p-3",
                        selectedPlan === plan.name ? "border-primary bg-primary/5" : "border-slate-200"
                      )}
                    >
                      <RadioGroupItem value={plan.name} className="mt-1" />
                      <span>
                        <span className="block font-semibold text-slate-800">{plan.name}</span>
                        <span className="block text-sm text-slate-700">{plan.price}</span>
                        <span className="block text-xs text-muted-foreground">{plan.description}</span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>

              <div className="flex items-start space-x-2 border-t pt-4">
                <Checkbox
                  id="confirm"
                  checked={confirmInfo}
                  onCheckedChange={(checked) => setConfirmInfo(!!checked)}
                />
                <div className="grid gap-1.5 leading-none">
                  <label
                    htmlFor="confirm"
                    className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                  >
                    Confirm Information
                  </label>
                  <p className="text-xs text-muted-foreground">
                    I confirm that the information provided is correct and
                    complete.
                  </p>
                </div>
              </div>

              <Button type="submit" className="w-full" disabled={isVendor && accountExists}>
                Create Account
              </Button>

              <div className="text-center text-sm">
                <span className="text-slate-600">Already have an account? </span>
                <Button
                  variant="link"
                  className="p-0 h-auto font-semibold"
                  onClick={() => setLocation("/")}
                >
                  Login Here
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}