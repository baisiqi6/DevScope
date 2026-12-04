import {
  buildForwardedAuthHeaders,
  forwardBackendJson,
  getBackendBaseUrl,
  noStoreJson,
} from "@/lib/backend-proxy";

export async function POST(req: Request) {
  try {
    // Pass the request stream through so Fastify can authenticate before parsing
    // the JSON and enforce its own body limit.
    const init = {
      method: "POST",
      headers: buildForwardedAuthHeaders(req, { contentType: "application/json" }),
      body: req.body,
      cache: "no-store" as const,
      redirect: "manual" as const,
      duplex: "half",
      signal: req.signal,
    };
    const { search } = new URL(req.url);
    const response = await fetch(`${getBackendBaseUrl()}/api/agent/workflow/stream${search}`, init);

    if (!response.ok || !response.body) return forwardBackendJson(response);

    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    console.error("[API Route] Failed to proxy workflow stream:", error);
    return noStoreJson({ error: "Failed to connect to backend" }, 500);
  }
}
