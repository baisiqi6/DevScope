import {
  buildForwardedAuthHeaders,
  forwardBackendJson,
  getBackendBaseUrl,
  noStoreJson,
  validateExecutionIdParam,
} from "@/lib/backend-proxy";

export async function GET(req: Request, { params }: { params: Promise<{ executionId: string }> }) {
  const executionId = validateExecutionIdParam((await params).executionId);
  if (!executionId) return noStoreJson({ error: "INVALID_EXECUTION_ID" }, 400);

  try {
    const { search } = new URL(req.url);
    const response = await fetch(`${getBackendBaseUrl()}/api/workflow/status/${executionId}${search}`, {
      method: req.method,
      headers: buildForwardedAuthHeaders(req),
      cache: "no-store",
      redirect: "manual",
      signal: req.signal,
    });
    return forwardBackendJson(response);
  } catch (error) {
    console.error("[API Route] Failed to check workflow status:", error);
    return noStoreJson({ error: "Failed to check workflow status" }, 500);
  }
}
