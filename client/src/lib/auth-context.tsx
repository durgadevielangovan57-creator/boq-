import { ChangeTemporaryPassword } from "@/components/supplier/ChangeTemporaryPassword";
import React, {
  createContext,
  useContext,
  useState,
  ReactNode,
  useEffect,
} from "react";
import { ACTIVE_ACCOUNT_MODE_KEY, isOrgSessionActive, setAuthToken } from "./api";
import { ORG_TOKEN_KEY } from "./orgApi";
import { queryClient } from "./queryClient";
import type { BillingCycle, LiveFeatureKey, OrgRole, PlanId, PlanLimits } from "@shared/plans";

export type UserRole =
  | "admin"
  | "supplier"
  | "user"
  | "purchase_team"
  | "software_team"
  | "pre_sales"
  | "contractor"
  | "product_manager"
  | "site_engineer"
  | "finance_team"
  | "vendor"
  | "client"
  | null;

export interface OrgPlanInfo {
  organizationId: number;
  planId: PlanId;
  planName: string;
  billingCycle: BillingCycle;
  subscriptionStatus: string;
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
  latestRequest: {
    requestedPlanId: PlanId;
    requestedPlanName: string;
    requestedBillingCycle: BillingCycle;
    status: "pending" | "approved" | "rejected";
    requestedAt: string;
    reviewedBy: string | null;
    reviewedAt: string | null;
  } | null;
}

interface User {
  id: string;
  username: string;
  role: UserRole;
  approved?: string;
  approvalReason?: string;
  fullName?: string;
  mobileNumber?: string;
  department?: string;
  employeeCode?: string;
  companyName?: string;
  gstNumber?: string;
  businessAddress?: string;
  createdAt?: string;
  updatedAt?: string;
  shopId?: string;
  orgPlan?: OrgPlanInfo;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (username: string, password: string, rememberMe?: boolean) => Promise<{
    user: User;
    token: string;
  }>;
  signup: (
    username: string,
    password: string,
    role: UserRole,
    fullName?: string,
    mobileNumber?: string,
    department?: string,
    employeeCode?: string,
    companyName?: string,
    gstNumber?: string,
    businessAddress?: string,
    plan?: string,
    shop?: Record<string, unknown>
  ) => Promise<{ linkedShop?: string | null } | void>;
  logout: () => void;
  refreshAuthUser: () => Promise<void>;
  isLoading: boolean;
  error: string | null;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const API_BASE = "/api";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const restoreOrgUser = async () => {
    const orgToken = localStorage.getItem(ORG_TOKEN_KEY);
    if (!orgToken) {
      setUser(null);
      setToken(null);
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/org/me`, {
        headers: { Authorization: `Bearer ${orgToken}` },
      });
      if (res.ok) {
        const me = await res.json();
        setToken(orgToken);
        setUser({
          id: String(me.userId),
          username: me.email,
          role: me.role,
          fullName: me.name,
          companyName: me.companyName,
          orgPlan: {
            organizationId: me.organizationId,
            planId: me.planId,
            planName: me.planName,
            billingCycle: me.billingCycle,
            subscriptionStatus: me.subscriptionStatus,
            limits: me.limits,
            allowedRoles: me.allowedRoles,
            features: me.features,
            usage: me.usage,
            projectCount: me.projectCount,
            staffCount: me.staffCount,
            projectValue: me.projectValue,
            latestRequest: me.latestRequest,
          },
        });
      } else {
        localStorage.removeItem(ORG_TOKEN_KEY);
        localStorage.removeItem(ACTIVE_ACCOUNT_MODE_KEY);
        setUser(null);
        setToken(null);
      }
    } catch (err) {
      console.warn("Failed to restore org user", err);
    }
  };

  const refreshAuthUser = async () => {
    if (isOrgSessionActive()) {
      await restoreOrgUser();
      return;
    }
    const stored = localStorage.getItem("authToken");
    if (stored) {
      try {
        const res = await fetch(`${API_BASE}/auth/me`, {
          headers: { Authorization: `Bearer ${stored}` },
        });
        if (res.ok) {
          setUser(await res.json());
        }
      } catch (err) {
        console.warn("Failed to refresh user", err);
      }
    }
  };

  /* =========================
     RESTORE TOKEN ON REFRESH
  ========================= */
  useEffect(() => {
    if (isOrgSessionActive()) {
      void restoreOrgUser();
      return;
    }

    const stored = localStorage.getItem("authToken");
    const remembered = localStorage.getItem("rememberMe") !== "false"; // default true for old sessions

    if (stored && !remembered) {
      // "Remember me" was off — only keep the session alive for as long as this
      // browser session lasts. sessionStorage is cleared when the tab/browser is
      // actually closed (but survives a plain page refresh), so its absence here
      // means the browser was closed and reopened since the user last logged in.
      const stillInSameSession = sessionStorage.getItem("authSession") === "1";
      if (!stillInSameSession) {
        localStorage.removeItem("authToken");
        localStorage.removeItem("rememberMe");
        return;
      }
    }

    if (stored) {
      sessionStorage.setItem("authSession", "1");
      setToken(stored);
      setAuthToken(stored);
    }
  }, []);

  useEffect(() => {
    const handleOrgChange = () => {
      if (isOrgSessionActive()) {
        void restoreOrgUser();
      }
    };
    window.addEventListener("org_auth_changed", handleOrgChange);
    return () => window.removeEventListener("org_auth_changed", handleOrgChange);
  }, []);

  /* =========================
     RESTORE USER FROM TOKEN
     - Fetch user profile if token exists
  ========================= */
  useEffect(() => {
    const restoreUser = async () => {
      if (isOrgSessionActive()) return;
      if (token) {
        try {
          const res = await fetch(`${API_BASE}/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const userData = await res.json();
            setUser(userData);
          } else {
            // Token invalid, clear it
            setToken(null);
            localStorage.removeItem("authToken");
          }
        } catch (err) {
          console.warn("Failed to restore user from token", err);
        }
      }
    };
    restoreUser();
  }, [token]);

  /* =========================
     SYNC TOKEN
  ========================= */
  useEffect(() => {
    if (isOrgSessionActive()) return;
    setAuthToken(token);
    if (token) {
      localStorage.setItem("authToken", token);
    }
  }, [token]);

  // Set when a vendor signs in with a temporary password.
  const [tempLogin, setTempLogin] = useState<{ username: string; password: string } | null>(null);

  /* =========================
     LOGIN
     - NO ROLE FROM FRONTEND
     - RETURNS { user, token }
  ========================= */
  const login = async (username: string, password: string, rememberMe: boolean = true) => {
    setIsLoading(true);
    setError(null);

    try {
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

      if (!res.ok) {
        let msg = "Login failed";
        try {
          const err = await res.json();
          msg = err?.message || msg;
          if (err?.mustChangePassword) setTempLogin({ username, password });
        } catch {
          // ignore JSON parse errors
        }
        throw new Error(msg);
      }

      const data = await res.json();

      const userObj: User = data.user;
      const authToken: string = data.token;

      // Store the token before setUser: data loads start as soon as the user is set.
      setAuthToken(authToken);
      localStorage.setItem("authToken", authToken);
      setUser(userObj);
      setToken(authToken);
      try {
        localStorage.setItem(ACTIVE_ACCOUNT_MODE_KEY, "boq");
        localStorage.setItem("rememberMe", rememberMe ? "true" : "false");
        sessionStorage.setItem("authSession", "1");
      } catch {
        /* ignore */
      }

      return { user: userObj, token: authToken };
    } catch (err: any) {
      setError(err?.message || "Login failed");
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  /* =========================
     SIGNUP
     - NO AUTO LOGIN
     - NO TOKEN STORAGE
  ========================= */
  const signup = async (
    username: string,
    password: string,
    role: UserRole,
    fullName?: string,
    mobileNumber?: string,
    department?: string,
    employeeCode?: string,
    companyName?: string,
    gstNumber?: string,
    businessAddress?: string,
    plan?: string,
    shop?: Record<string, unknown>
  ) => {
    setIsLoading(true);
    setError(null);

    try {
      const res = await fetch(`${API_BASE}/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username,
          password,
          role: role || "user",
          fullName: fullName || "",
          mobileNumber: mobileNumber || "",
          department: department || "",
          employeeCode: employeeCode || "",
          companyName: companyName || "",
          gstNumber: gstNumber || "",
          businessAddress: businessAddress || "",
          plan,
          shop,
        }),
      });

      if (!res.ok) {
        let msg = "Signup failed";
        try {
          const err = await res.json();
          msg = err?.message || msg;
        } catch {
          // ignore JSON parse errors
        }
        throw new Error(msg);
      }

      // ✅ backend returns ONLY user (no token)
      const data = await res.json();

      // ❌ DO NOT set user
      // ❌ DO NOT set token
      return data;
    } catch (err: any) {
      setError(err?.message || "Signup failed");
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  /* =========================
     LOGOUT
  ========================= */
  const logout = () => {
    setUser(null);
    setToken(null);
    setAuthToken(null);
    queryClient.clear();
    try {
      localStorage.removeItem("authToken");
      localStorage.removeItem(ORG_TOKEN_KEY);
      localStorage.removeItem(ACTIVE_ACCOUNT_MODE_KEY);
      localStorage.removeItem("rememberMe");
      sessionStorage.removeItem("authSession");
    } catch {
      /* ignore */
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        login,
        signup,
        logout,
        refreshAuthUser,
        isLoading,
        error,
      }}
    >
      {children}
      {tempLogin && <ChangeTemporaryPassword {...tempLogin} onClose={() => setTempLogin(null)} />}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}