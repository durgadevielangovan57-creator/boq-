// Company accounts (SUBSCRIPTIONS_ENABLED). Separate token from the BOQ user login.
export const ORG_TOKEN_KEY = "orgToken";

export type OrgApiError = Error & {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
};

export async function orgRequest<T = any>(
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  body?: unknown,
): Promise<T> {
  const token = localStorage.getItem(ORG_TOKEN_KEY);
  const res = await fetch(`/api/org/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const err: OrgApiError = Object.assign(
      new Error(data?.message || "Request failed"),
      { status: res.status, code: data?.code, data: data ?? undefined },
    );
    throw err;
  }
  return data as T;
}

export async function orgApi<T = any>(path: string, body?: unknown): Promise<T> {
  return orgRequest<T>(path, body !== undefined ? "POST" : "GET", body);
}

export async function orgExportProjectsCsv(): Promise<Blob> {
  const token = localStorage.getItem(ORG_TOKEN_KEY);
  const res = await fetch("/api/org/projects/export", {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const err: OrgApiError = Object.assign(
      new Error(data?.message || "Export failed"),
      { status: res.status, code: data?.code, data: data ?? undefined },
    );
    throw err;
  }
  return res.blob();
}
