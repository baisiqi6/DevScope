import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as stream } from "@/app/api/agent/workflow/stream/route";
import { GET as report } from "@/app/api/reports/[executionId]/route";
import { GET as status } from "@/app/api/workflow/status/[executionId]/route";

const authHeaders = {
  cookie: "devscope_session=test",
  authorization: "Bearer test",
  origin: "https://devscope.example",
  "x-csrf-token": "test-csrf",
  "x-user-id": "99",
};

const executionId = "analysis-01_a_b";
const params = (id: string) => ({ params: Promise.resolve({ executionId: id }) });
const readRequest = () => new Request("https://devscope.example", { headers: authHeaders });
const streamRequest = () => new Request("https://devscope.example", {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify({ repos: ["org/repo"], analysisType: "single_repo" }),
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("backend proxy helpers", () => {
  it("forwards only the explicit headers, including claimed user ID for backend rejection", async () => {
    const { buildForwardedAuthHeaders } = await import("./backend-proxy");
    const req = new Request("https://devscope.example", {
      headers: { ...authHeaders, host: "untrusted.example", "content-type": "text/plain", "x-extra": "no" },
    });
    expect(Object.fromEntries(new Headers(buildForwardedAuthHeaders(req)))).toEqual(authHeaders);
    expect(new Headers(buildForwardedAuthHeaders(req, { contentType: "application/json" })).get("content-type"))
      .toBe("application/json");
  });

  it.each(["", ".", "..", "repo.id", "repo..id", "../other", "a/b", "a%2fb", "a?b", "a#b", "a b", "a\n", "a".repeat(129)])(
    "rejects unsafe execution ID %j", async (id) => {
      const { validateExecutionIdParam } = await import("./backend-proxy");
      expect(validateExecutionIdParam(id)).toBeNull();
    },
  );

  it("accepts execution IDs of up to 128 characters", async () => {
    const { validateExecutionIdParam } = await import("./backend-proxy");
    expect(validateExecutionIdParam(executionId)).toBe(executionId);
    expect(validateExecutionIdParam("a".repeat(128))).toBe("a".repeat(128));
  });
});

describe.each([
  ["workflow status", status, "/api/workflow/status/"],
  ["report", report, "/api/reports/"],
] as const)("%s route", (_name, handler, path) => {
  it("rejects an invalid path without calling the backend", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handler(readRequest(), params("a/../b"));
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([200, 401, 403, 404, 412, 429])("preserves JSON and HTTP %i without caching", async (code) => {
    vi.stubEnv("BACKEND_URL", "");
    vi.stubEnv("API_REWRITE_TARGET", "http://api:3100");
    const body = code === 200 ? { executionId } : { error: "BACKEND_ERROR", detail: code };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(body, { status: code }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await handler(readRequest(), params(executionId));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://api:3100" + path + executionId);
    expect(init.cache).toBe("no-store");
    expect(Object.fromEntries(new Headers(init.headers))).toEqual(authHeaders);
    expect(response.status).toBe(code);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(body);
  });

  it("does not turn an inherited HEAD request into a GET", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 405, headers: { Allow: "GET" } }));
    vi.stubGlobal("fetch", fetchMock);
    const req = new Request("https://devscope.example", { method: "HEAD", headers: authHeaders });

    const response = await handler(req, params(executionId));
    expect(fetchMock.mock.calls[0][1].method).toBe("HEAD");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });
});

it.each([
  ["workflow status", "/api/workflow/status/" + executionId, status],
  ["report", "/api/reports/" + executionId, report],
  ["workflow stream", "/api/agent/workflow/stream", stream],
] as const)("%s forwards the query string for backend authorization", async (_name, path, handler) => {
  vi.stubEnv("BACKEND_URL", "http://api:3100");
  const query = "?userId=2&tag=a%2Bb&tag=c";
  const fetchMock = vi.fn((url: string) =>
    new URL(url).searchParams.has("userId")
      ? Response.json({ error: "FORBIDDEN" }, { status: 403 })
      : Response.json({ executionId }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const req = new Request("https://devscope.example" + path + query, {
    method: handler === stream ? "POST" : "GET",
  });

  const response = await handler(req, params(executionId));

  expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://api:3100" + path + query, expect.any(Object));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "FORBIDDEN" });
});

describe("workflow stream route", () => {
  it("forwards credentials and streams the response without caching", async () => {
    vi.stubEnv("BACKEND_URL", "http://api:3100");
    vi.stubEnv("API_REWRITE_TARGET", "http://fallback:3100");
    const payload = 'data: {"type":"done"}\n\n';
    const fetchMock = vi.fn().mockResolvedValue(new Response(payload));
    vi.stubGlobal("fetch", fetchMock);

    const response = await stream(streamRequest());
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://api:3100/api/agent/workflow/stream");
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(new Headers(init.headers)))
      .toEqual({ ...authHeaders, "content-type": "application/json" });
    expect(await new Response(init.body).json()).toEqual({ repos: ["org/repo"], analysisType: "single_repo" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(payload);
  });

  it("lets the backend reject malformed JSON after its own auth preflight", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: "INVALID_REQUEST" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const req = new Request("https://devscope.example", { method: "POST", body: "{" });

    const response = await stream(req);
    expect(await new Response(fetchMock.mock.calls[0][1].body).text()).toBe("{");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it.each([401, 403, 404, 412, 429])("preserves backend JSON and HTTP %i", async (code) => {
    const payload = '{"error":"BACKEND_ERROR","message":"保持原样"}';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(payload, {
      status: code, headers: { "content-type": "application/json" },
    })));
    const response = await stream(streamRequest());
    expect(response.status).toBe(code);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(payload);
  });
});
