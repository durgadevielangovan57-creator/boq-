import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";

/** Returns an error message, or null when the password was set. */
export async function setVendorPassword(shopId: string, password: string): Promise<string | null> {
    const res = await apiFetch(`/api/shops/${shopId}/vendor-password`, {
        method: "POST",
        body: JSON.stringify({ password }),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.message || "Could not set the password";
}

export function VendorPasswordPanel({ shopId, email }: { shopId: string; email?: string }) {
    const { toast } = useToast();
    const [info, setInfo] = useState<{ status: string; changedAt: string | null } | null>(null);
    const [password, setPassword] = useState("");
    // Kept on screen only until the page is reloaded; the server stores a one-way hash.
    const [justSet, setJustSet] = useState("");
    // The shop list can be long, so each row asks for its status only once it is on screen.
    const box = useRef<HTMLDivElement>(null);
    const [seen, setSeen] = useState(false);
    useEffect(() => {
        if (!box.current) return;
        const watcher = new IntersectionObserver(([e]) => { if (e.isIntersecting) setSeen(true); });
        watcher.observe(box.current);
        return () => watcher.disconnect();
    }, []);

    const load = () =>
        apiFetch(`/api/shops/${shopId}/vendor-password`)
            .then((r) => (r.ok ? r.json() : null))
            .then(setInfo)
            .catch(() => setInfo(null));

    useEffect(() => {
        if (seen) load();
    }, [seen, shopId, email]);

    if (!info) return <div ref={box} className="min-h-4" />;
    const status =
        info.status === "temporary" ? "Temporary password, not yet changed"
            : info.status === "none" ? "No vendor login yet"
                : info.changedAt ? `Changed by vendor on ${new Date(info.changedAt).toLocaleDateString()}`
                    : "Set by vendor";

    const save = async () => {
        const problem = await setVendorPassword(shopId, password);
        toast(problem
            ? { title: "Error", description: problem, variant: "destructive" }
            : { title: "Temporary password set", description: "Share it with the vendor." });
        if (!problem) {
            setJustSet(password);
            setPassword("");
            load();
        }
    };

    return (
        <div>
            <Label className="text-xs font-semibold">Password status: {status}</Label>
            <div className="flex gap-2">
                <Input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="New temporary password" autoComplete="off" />
                <Button size="sm" variant="outline" onClick={save} disabled={password.length < 6}>Set password</Button>
            </div>
            {justSet && (
                <p className="text-sm mt-1">
                    Password you just set: <span className="font-mono font-semibold select-all">{justSet}</span>
                    <Button type="button" size="sm" variant="ghost" onClick={() => navigator.clipboard?.writeText(justSet)}>Copy</Button>
                </p>
            )}
            <p className="text-xs text-muted-foreground">Save a new vendor email before setting a password.</p>
        </div>
    );
}