import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import apiFetch from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

/**
 * Custom-role access (Roles & Permissions page) for the UI.
 *
 *  • User with NO custom role, admin, software_team  ->  can() is always true
 *    (nothing is hidden, exactly as before).
 *  • User WITH a custom role -> can(module, action) follows the role's ticks,
 *    the same table the backend enforces (server/access_gate.ts).
 *
 * The backend is the real lock; this only hides/disables buttons so the user
 * never clicks something that would answer "Insufficient permissions".
 */
export type AccessAction = "view" | "create" | "edit" | "delete" | "approve";
export type AccessAlt = [string, AccessAction | "any"] | string;
type PermMap = Record<string, Partial<Record<AccessAction, boolean>>>;

const FULL = ["admin", "software_team"];

export function useAccess() {
    const { user } = useAuth() as any;
    const role: string | undefined = user?.role;
    const enabled = !!user && !FULL.includes(String(role));

    const q = useQuery<{ role: { id: string; name: string } | null; permissions: PermMap }>({
        queryKey: ["/api/access-roles/my-access"],
        enabled,
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        queryFn: async () => {
            const res = await apiFetch("/api/access-roles/my-access");
            if (!res.ok) return { role: null, permissions: {} };
            return res.json();
        },
    });

    const restricted = enabled && !!q.data?.role;
    const perms: PermMap = q.data?.permissions || {};

    /** can("manage_materials", "delete")  |  can("create_product_category_add")  (any tick) */
    const can = (module: string, action: AccessAction | "any" = "any"): boolean => {
        if (!restricted) return true;
        const p = perms[module];
        if (!p) return false;
        return action === "any" ? Object.values(p).some(Boolean) : !!p[action];
    };

    /** true if ANY of the alternatives is granted, e.g. canAny(["a"], ["b","edit"]) */
    const canAny = (...alts: AccessAlt[]): boolean => {
        if (!restricted) return true;
        return alts.some((a) => (typeof a === "string" ? can(a) : can(a[0], a[1])));
    };

    return { restricted, roleName: q.data?.role?.name ?? null, loading: enabled && q.isLoading, can, canAny };
}

/** <Can module="manage_materials" action="delete"> …button… </Can>  — renders nothing if not allowed. */
export function Can({
    module,
    action = "any",
    any,
    children,
    fallback = null,
}: {
    module?: string;
    action?: AccessAction | "any";
    any?: AccessAlt[];
    children: ReactNode;
    fallback?: ReactNode;
}) {
    const { can, canAny } = useAccess();
    const ok = any ? canAny(...any) : module ? can(module, action) : true;
    return <>{ok ? children : fallback}</>;
}