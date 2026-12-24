import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

export const EMPTY_SHOP = {
    name: "", location: "", city: "", state: "Tamil Nadu", country: "India", pincode: "",
    gstNo: "", new_location: "", terms_and_conditions: "", categories: [] as string[],
};
export type VendorShop = typeof EMPTY_SHOP;

type Props = { shop: VendorShop; onChange: (shop: VendorShop) => void };

/** Shop details for a vendor whose shop is not registered yet (part of the signup form). */
export function VendorShopFields({ shop, onChange }: Props) {
    const [categories, setCategories] = useState<string[]>([]);
    const [matches, setMatches] = useState<{ name: string; city?: string }[]>([]);

    useEffect(() => {
        fetch("/api/vendor-categories")
            .then((r) => (r.ok ? r.json() : { categories: [] }))
            .then((d) => setCategories((d.categories || []).map((c: any) => c.name ?? c)))
            .catch(() => setCategories([]));
    }, []);

    useEffect(() => {
        const q = shop.name.trim();
        if (q.length < 3) {
            setMatches([]);
            return;
        }
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            fetch(`/api/vendor-signup/shops?q=${encodeURIComponent(q)}`, { signal: controller.signal })
                .then((r) => (r.ok ? r.json() : { shops: [] }))
                .then((d) => setMatches(d.shops || []))
                .catch(() => { });
        }, 300);
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [shop.name]);

    const field = (key: Exclude<keyof VendorShop, "categories">, placeholder: string, required = false) => (
        <Input
            aria-label={placeholder}
            placeholder={required ? `${placeholder} *` : placeholder}
            required={required}
            value={shop[key]}
            onChange={(e) => onChange({ ...shop, [key]: e.target.value })}
        />
    );

    return (
        <div className="space-y-4">
            <Label>Your shop</Label>
            {field("name", "Shop name", true)}
            {matches.length > 0 && (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    <p className="font-semibold">Already registered with a similar name:</p>
                    <ul>
                        {matches.map((m, i) => (
                            <li key={i}>{m.name}{m.city ? `, ${m.city}` : ""}</li>
                        ))}
                    </ul>
                    <p className="mt-1">
                        If one of these is your shop, don’t register it again. Ask the Purchase Team to add your
                        email to it, then sign up with that email.
                    </p>
                </div>
            )}
            <Textarea
                aria-label="Address"
                placeholder="Address *"
                required
                value={shop.location}
                onChange={(e) => onChange({ ...shop, location: e.target.value })}
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {field("city", "City", true)}
                {field("state", "State")}
                {field("pincode", "Pincode")}
                {field("country", "Country")}
            </div>
            {field("gstNo", "GST number")}
            {field("new_location", "Location / landmark")}
            {field("terms_and_conditions", "Terms and conditions")}
            <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Vendor categories *</legend>
                <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto rounded-md border p-3">
                    {categories.map((name) => (
                        <label key={name} className="flex items-center gap-2 text-sm">
                            <Checkbox
                                checked={shop.categories.includes(name)}
                                onCheckedChange={(on) =>
                                    onChange({
                                        ...shop,
                                        categories: on ? [...shop.categories, name] : shop.categories.filter((c) => c !== name),
                                    })
                                }
                            />
                            {name}
                        </label>
                    ))}
                    {categories.length === 0 && (
                        <p className="col-span-2 text-xs text-muted-foreground">No categories available. Contact the Purchase Team.</p>
                    )}
                </div>
            </fieldset>
        </div>
    );
}