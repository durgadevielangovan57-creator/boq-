// Company accounts keep their own token, separate from the BOQ user login.
export const COMPANY_TOKEN_KEY = "companyToken";

export async function companyApi(path: string, body?: unknown) {
  const token = localStorage.getItem(COMPANY_TOKEN_KEY);
  const res = await fetch(`/api/company/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || "Request failed"), { status: res.status });
  return data;
}