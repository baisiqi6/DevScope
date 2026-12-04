const forwardedAuthHeaders = ["cookie", "authorization", "origin", "x-csrf-token", "x-user-id"];

export function getBackendBaseUrl(): string {
  return process.env.BACKEND_URL || process.env.API_REWRITE_TARGET || "http://localhost:3100";
}

export function buildForwardedAuthHeaders(req: Request, options?: { contentType?: string }): Headers {
  const headers = new Headers();
  for (const name of forwardedAuthHeaders) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (options?.contentType) headers.set("Content-Type", options.contentType);
  return headers;
}

export function validateExecutionIdParam(executionId: string): string | null {
  return /^[A-Za-z0-9_-]{1,128}$/.test(executionId) ? executionId : null;
}

const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };

export function noStoreJson(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: jsonHeaders });
}

export function forwardBackendJson(response: Response): Response {
  const headers = new Headers(jsonHeaders);
  for (const name of ["allow", "retry-after"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
