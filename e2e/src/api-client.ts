/** Small JSON client for the RolloutLab API, acting as one synthetic user per call. */

export interface JsonResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
}

export const SCOPE = {
  workspaceId: "storefront",
  flagKey: "new-checkout",
  environmentKey: "production",
} as const;

export function flagPath(scope = SCOPE): string {
  return `/workspaces/${scope.workspaceId}/flags/${scope.flagKey}/environments/${scope.environmentKey}`;
}

export function createClient(apiUrl: string) {
  async function request<T>(
    method: string,
    pathname: string,
    user: string | null,
    body?: unknown,
  ): Promise<JsonResponse<T>> {
    const headers: Record<string, string> = {};
    if (user !== null) headers["x-rolloutlab-user"] = user;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${apiUrl}${pathname}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }

  return {
    get: <T = Record<string, unknown>>(pathname: string, user: string | null) =>
      request<T>("GET", pathname, user),
    post: <T = Record<string, unknown>>(pathname: string, user: string | null, body: unknown) =>
      request<T>("POST", pathname, user, body),
  };
}

export type Client = ReturnType<typeof createClient>;

/** Fetches a dashboard page and returns its text with tags and comments removed. */
export async function dashboardText(webUrl: string, pathname: string): Promise<{
  status: number;
  text: string;
}> {
  const response = await fetch(`${webUrl}${pathname}`);
  const html = await response.text();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ");
  return { status: response.status, text };
}
