import { useEffect, useState } from "react";
import { Layout } from "@/components/layout/Layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";

type Kind = "categories" | "shops" | "materials" | "products" | "templates";
const KINDS: { key: Kind; label: string }[] = [
    { key: "categories", label: "Categories & Subcategories" },
    { key: "shops", label: "Shops" },
    { key: "materials", label: "Materials" },
    { key: "products", label: "Products" },
    { key: "templates", label: "Material Templates" },
];

type Company = { id: number; companyName: string; planId: string; shared: Kind[] } & Record<Kind, number>;

export default function OrgDataAssign() {
    const { toast } = useToast();
    const [companies, setCompanies] = useState<Company[] | null>(null);
    const [original, setOriginal] = useState<Record<Kind, number> | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState<string | null>(null);

    const call = async (path: string, body?: unknown) => {
        const res = await fetch(`/api/org/superadmin/${path}`, {
            method: body ? "POST" : "GET",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("authToken") ?? ""}` },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || "Request failed");
        return data;
    };

    const load = () =>
        call("companies")
            .then((d) => {
                setCompanies(d.companies);
                setOriginal(d.original);
                setError("");
            })
            .catch((e) => setError(e.message));
    useEffect(() => {
        load();
    }, []);

    const change = async (c: Company, kind: Kind, assign: boolean) => {
        const label = KINDS.find((k) => k.key === kind)!.label;
        if (!assign && !window.confirm(`Remove shared ${label} from ${c.companyName}? Anything this company created itself is kept.`)) return;
        setBusy(`${c.id}-${kind}`);
        try {
            await call(`share/${c.id}/${assign ? "assign" : "unassign"}`, { kinds: [kind] });
            toast({ title: assign ? "Assigned" : "Removed", description: `${label} - ${c.companyName}` });
            await load();
        } catch (e: any) {
            toast({ title: "Error", description: e.message, variant: "destructive" });
        } finally {
            setBusy(null);
        }
    };

    return (
        <Layout>
            <div className="space-y-6">
                <div className="flex items-center justify-between gap-4">
                    <div>
                        <h1 className="text-3xl font-bold">Assign Data to Companies</h1>
                        <p className="text-sm text-muted-foreground">
                            Assigned data is shared, not copied, so nothing is duplicated. The company can use it but cannot change it. Whatever
                            the company creates itself stays in its own account. Removing a share never deletes the company's own data or your original data.
                        </p>
                    </div>
                    <Button variant="outline" onClick={load}>Refresh</Button>
                </div>

                {error ? (
                    <p className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
                ) : !companies ? (
                    <p className="text-muted-foreground">Loading...</p>
                ) : companies.length === 0 ? (
                    <p className="text-muted-foreground">No registered companies yet.</p>
                ) : (
                    companies.map((c) => (
                        <Card key={c.id}>
                            <CardContent className="space-y-3 p-4">
                                <p className="font-semibold">{c.companyName}</p>
                                <div className="divide-y">
                                    {KINDS.map((k) => {
                                        const on = c.shared.includes(k.key);
                                        const working = busy === `${c.id}-${k.key}`;
                                        return (
                                            <div key={k.key} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
                                                <div>
                                                    <span className="font-medium">{k.label}</span>
                                                    <span className="ml-2 text-xs text-muted-foreground">
                                                        {on ? `Shared (${original?.[k.key] ?? 0} from original)` : "Not shared"}{k.key !== "templates" && ` · company's own: ${c[k.key]}`}
                                                    </span>
                                                </div>
                                                {on ? (
                                                    <Button size="sm" variant="outline" disabled={working} onClick={() => change(c, k.key, false)}>Remove</Button>
                                                ) : (
                                                    <Button size="sm" disabled={working} onClick={() => change(c, k.key, true)}>Assign</Button>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </CardContent>
                        </Card>
                    ))
                )}
            </div>
        </Layout>
    );
}