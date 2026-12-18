import {
    getZohoAccessToken,
    invalidateCachedZohoAccessToken,
} from "./token_service";
import { getCurrentOrgZohoTarget } from "./org_connection";

export const ZOHO_BOOKS_API_DOMAIN =
    process.env.ZOHO_BOOKS_API_DOMAIN || "https://www.zohoapis.in";
export const ZOHO_BOOKS_ORGANIZATION_ID =
    process.env.ZOHO_BOOKS_ORGANIZATION_ID || "";

// This Zoho Books organization is on the GST (India) edition, which
// requires every Purchase Order line item to declare a Tax, a Tax
// Exemption, or Reverse Charge - it will 422 ("Specify either a Tax or
// Tax Exemption or Reverse Charge.") otherwise, even if the item itself
// has no tax preference configured. These are optional, admin-configured
// fallbacks used only when a line item's own Zoho Books item has no tax
// of its own (see zoho_routes.ts). Precedence when resolving a line
// item's tax: 1) the item's own Zoho Books tax_id, 2) ZOHO_DEFAULT_TAX_ID,
// 3) ZOHO_DEFAULT_TAX_EXEMPTION_ID. If none apply, the sync fails with a
// clear, actionable message instead of guessing.
export const ZOHO_DEFAULT_TAX_ID = process.env.ZOHO_DEFAULT_TAX_ID || "";
export const ZOHO_DEFAULT_TAX_EXEMPTION_ID =
    process.env.ZOHO_DEFAULT_TAX_EXEMPTION_ID || "";

/**
 * Zoho Books rejects any text field (item name, description, notes, terms, ...)
 * containing the characters "<" or ">" with: "The characters < and > are not
 * supported. Please remove them and try again." Sanitize every string in an
 * outgoing body so a stray "<" in a material name or description can't fail a sync.
 *  - Real HTML tags ("<b>", "</p>", "<br/>") are removed; other "<text>" becomes "(text)".
 *  - "<=" / ">=" become "at most" / "at least"; remaining "<" / ">" become
 *    "less than" / "greater than" so the meaning survives (e.g. "Pipe <10mm").
 * Returns a new value; the input is never mutated (payloads are reused across retries).
 */
export function sanitizeZohoText(value: string): string {
    if (!/[<>]/.test(value)) return value;
    return value
        .replace(/<\/?(?:b|i|u|p|br|hr|div|span|strong|em|ul|ol|li|a|table|tr|td|th|h[1-6])\b[^<>]*>/gi, " ")
        .replace(/<([A-Za-z][\w .-]{0,40})>/g, "($1)")
        .replace(/<=/g, " at most ")
        .replace(/>=/g, " at least ")
        .replace(/</g, " less than ")
        .replace(/>/g, " greater than ")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

export function sanitizeZohoBody<T>(body: T): T {
    if (typeof body === "string") return sanitizeZohoText(body) as unknown as T;
    if (Array.isArray(body)) return body.map((v) => sanitizeZohoBody(v)) as unknown as T;
    if (body && typeof body === "object" && Object.getPrototypeOf(body) === Object.prototype) {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(body as Record<string, any>)) out[k] = sanitizeZohoBody(v);
        return out as T;
    }
    return body;
}

/**
 * Backend-only helper for calling the Zoho Books v3 API. Handles attaching
 * the (server-cached) OAuth access token and org id, and retries once after
 * refreshing the token on a 401. Never accepts or logs a raw token from the
 * caller - the token is always sourced from token_service.
 */
export async function zohoApiRequest(
    path: string,
    init: { method?: string; body?: any } = {}
): Promise<{ ok: boolean; status: number; data: any }> {
    const accessToken = await getZohoAccessToken();

    // null outside runWithZohoOrg() => the original global Zoho (unchanged behavior).
    const orgTarget = await getCurrentOrgZohoTarget();
    const url = new URL(`/books/v3${path}`, orgTarget ? orgTarget.apiDomain : ZOHO_BOOKS_API_DOMAIN);
    if (!url.searchParams.has("organization_id")) {
        url.searchParams.set("organization_id", orgTarget ? orgTarget.zohoOrgId : ZOHO_BOOKS_ORGANIZATION_ID);
    }

    const doFetch = async (token: string) =>
        fetch(url.toString(), {
            method: init.method || "GET",
            headers: {
                Authorization: `Zoho-oauthtoken ${token}`,
                "Content-Type": "application/json",
            },
            body: init.body ? JSON.stringify(sanitizeZohoBody(init.body)) : undefined,
        });

    let res = await doFetch(accessToken);

    // If Zoho says the access token is invalid/expired, refresh once and retry.
    if (res.status === 401) {
        invalidateCachedZohoAccessToken();
        const freshToken = await getZohoAccessToken();
        res = await doFetch(freshToken);
    }

    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
}