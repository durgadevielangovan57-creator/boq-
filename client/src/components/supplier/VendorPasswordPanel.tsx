import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";

/** Saves the password (and vendor email, if given). Returns an error message, or null on success. */
export async function setVendorPassword(shopId: string, password: string, email?: string): Promise<string | null> {
    const res = await apiFetch(`/api/shops/${shopId}/vendor-password`, {
        method: "POST",
        body: JSON.stringify({ password, email }),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.message || "Could not save the password";
}

type Props = {
    shopId: string;
    email?: string;
    // Edit form: the parent holds what was typed and saves it with "Save Changes".
    value?: string | null;
    onChange?: (password: string) => void;
};

export function VendorPasswordPanel({ shopId, email, value, onChange }: Props) {
    const { toast } = useToast();
    const [info, setInfo] = useState<{ password: string } | null>(null);
    const [typed, setTyped] = useState<string | null>(null);
    // The shop list can be long, so each row asks for its password only once it is on screen.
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
            .then((data) => { setInfo(data); setTyped(null); })
            .catch(() => setInfo(null));

    useEffect(() => {
        if (seen) load();
    }, [seen, shopId, email]);

    // In the edit form the field is always shown, so a new vendor can be given a password too.
    if (!info && !onChange) return <div ref={box} className="min-h-4" />;

    const stored = info?.password || "";
    const current = (onChange ? value : typed) ?? stored;

    const save = async () => {
        const problem = await setVendorPassword(shopId, current);
        toast(problem
            ? { title: "Error", description: problem, variant: "destructive" }
            : { title: "Password saved", description: "The vendor can log in with this password." });
        if (!problem) load();
    };

    return (
        <div ref={box}>
            <Label className="text-xs font-semibold">Password</Label>
            <div className="flex gap-2">
                <Input
                    value={current}
                    onChange={(e) => (onChange ?? setTyped)(e.target.value)}
                    placeholder={info && !stored ? "Not saved yet - type a password" : "Password"}
                    autoComplete="off"
                />
                {!onChange && (
                    <Button size="sm" variant="outline" onClick={save} disabled={current.length < 6 || current === stored}>Save password</Button>
                )}
            </div>
            {onChange && <p className="text-xs text-muted-foreground">Saved when you click Save Changes (at least 6 characters).</p>}
        </div>
    );
}