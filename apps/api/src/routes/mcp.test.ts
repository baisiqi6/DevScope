import type { Db } from "@devscope/db";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApiApp } from "../app";

const origin = "https://devscope.test";
const token = "dsk_" + "a".repeat(43);
const authorization = "Bearer " + token;
const cookie = "devscope_session=" + "b".repeat(43);
const principal = {
  user: { id: 1, role: "member", name: "Test User" },
  pat: { id: 10, scope: "read" },
};
const selectPat = vi.fn(async () => [principal]);
const touchPat = vi.fn(async () => [principal]);
const execute = vi.fn(async () => ({ rows: [] }));
const db = {
  select: () => ({ from: () => ({ innerJoin: () => ({ where: selectPat }) }) }),
  update: () => ({ set: () => ({ from: () => ({ where: () => ({ returning: touchPat }) }) }) }),
  execute,
} as unknown as Db;

const betaOptions = {
  db,
  origin,
  sessionPepper: "synthetic-mcp-test-pepper",
  oauthCallbackUrl: origin + "/api/auth/oauth/callback",
  oauthProvider: { buildAuthorizeUrl: vi.fn(), exchangeCode: vi.fn(), fetchViewer: vi.fn() },
};

const protocolVersion = "2025-11-25";
const initialize = { protocolVersion, capabilities: {}, clientInfo: { name: "remote-mcp-test", version: "1" } };

function rpc(app: FastifyInstance, method: string, params?: object, headers?: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
      ...headers,
    },
    payload: { jsonrpc: "2.0", ...(method === "notifications/initialized" ? {} : { id: 1 }), method, params },
  });
}

let app: FastifyInstance;

afterEach(async () => {
  await app?.close();
  vi.clearAllMocks();
});

describe.each(["single-user", "invite-beta"] as const)("remote MCP in %s", (mode) => {
  function buildApp() {
    app = mode === "single-user" ? buildApiApp({ mode, db }) : buildApiApp({ mode, ...betaOptions });
    return app;
  }

  it.each(["GET", "DELETE", "PUT", "PATCH", "OPTIONS"] as const)("returns 405 for %s", async (method) => {
    const response = await buildApp().inject({
      method,
      url: "/mcp",
      headers: { origin, "access-control-request-method": "POST" },
    });
    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("POST");
    expect(response.json()).toEqual({ error: "METHOD_NOT_ALLOWED" });
    expect(selectPat).not.toHaveBeenCalled();
  });

  it("initializes, lists all 42 tools and calls health without MCP session state", async () => {
    const innerHeaders: { authorization?: string; cookie?: string; userId?: string | string[] }[] = [];
    buildApp().addHook("onRequest", async (req) => {
      if (req.url.startsWith("/trpc/")) {
        innerHeaders.push({
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
          userId: req.headers["x-user-id"],
        });
      }
    });
    const headers: Record<string, string> = mode === "invite-beta"
      ? { authorization, origin, cookie: "theme=dark" }
      : { authorization, cookie, "x-user-id": "99" };
    const initialized = await rpc(app, "initialize", initialize, headers);
    expect(initialized.statusCode).toBe(200);
    expect(initialized.headers["mcp-session-id"]).toBeUndefined();
    expect(initialized.json().result).toMatchObject({ protocolVersion, serverInfo: { name: "devscope" } });
    const notification = await rpc(app, "notifications/initialized", undefined, headers);
    expect(notification.statusCode).toBe(202);
    expect(notification.body).toBe("");

    const listed = await rpc(app, "tools/list", {}, headers);
    expect(listed.statusCode).toBe(200);
    const tools = listed.json<{ result: { tools: { name: string }[] } }>().result.tools.map(({ name }) => name);
    expect(tools).toHaveLength(42);
    expect(tools).toEqual(expect.arrayContaining([
      "devscope_health", "devscope_list_repositories", "devscope_get_repository", "devscope_update_repo_note",
      "devscope_update_repo_priority", "devscope_get_repository_releases",
      "devscope_get_group_activity_digest",
    ]));

    const called = await rpc(app, "tools/call", { name: "devscope_health", arguments: {} }, headers);
    expect(called.statusCode).toBe(200);
    expect(called.headers["content-type"]).toMatch(/^application\/json/);
    expect(called.headers["mcp-session-id"]).toBeUndefined();
    expect(JSON.parse(called.json().result.content[0].text)).toMatchObject({ status: "ok" });
    expect(innerHeaders).toEqual([{
      authorization: mode === "invite-beta" ? authorization : undefined,
      cookie: undefined,
      userId: undefined,
    }]);
    expect(touchPat).toHaveBeenCalledTimes(mode === "invite-beta" ? 4 : 0);
  });

  it("enforces the SDK Accept header and rejects an untrusted Origin", async () => {
    buildApp();
    const headers = { authorization, accept: "application/json" };
    expect((await rpc(app, "initialize", initialize, headers)).statusCode).toBe(406);
    expect((await rpc(app, "initialize", initialize, { authorization, origin: "https://other.test" })).statusCode).toBe(403);
  });
});

describe("remote MCP invite-beta credential preflight", () => {
  it("allows a read PAT to query a digest and hides missing or foreign groups", async () => {
    app = buildApiApp({ mode: "invite-beta", ...betaOptions });
    const response = await rpc(app, "tools/call", {
      name: "devscope_get_group_activity_digest", arguments: { groupId: 99 },
    }, { authorization });
    expect(response.statusCode).toBe(200);
    expect(response.json().result).toMatchObject({
      isError: true, content: [{ text: "Resource not found" }],
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "anonymous", headers: {}, status: 401, error: "AUTHENTICATION_REQUIRED" },
    { name: "Cookie only", headers: { cookie }, status: 401, error: "AUTHENTICATION_REQUIRED" },
    { name: "mixed credentials", headers: { cookie, authorization }, status: 401, error: "AUTHENTICATION_REQUIRED" },
    { name: "claimed user", headers: { authorization, "x-user-id": "99" }, status: 403, error: "FORBIDDEN" },
  ])("rejects $name before database access", async ({ headers, status, error }) => {
    app = buildApiApp({ mode: "invite-beta", ...betaOptions });
    const response = await rpc(app, "initialize", initialize, headers as Record<string, string>);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ error });
    expect(selectPat).not.toHaveBeenCalled();
  });
});
