import { encryptGitHubAccessToken, githubCredentials, hashSecretToken, repositoryGroups, sessions, users, userWatchedRepositories, type Db } from "@devscope/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApiApp, inviteBetaRouteRegistry } from "./app";
import { appRouter } from "./router";
import type { ExternalServicesOverrides } from "./context";

vi.mock("./env", () => { throw new Error("App assembly must not load the process environment"); });

const origin = "https://devscope.test";
const db = new Proxy({} as Db, {
  get() {
    throw new Error("This request must not access the database");
  },
});
const options = {
  mode: "invite-beta",
  db,
  origin,
  sessionPepper: "synthetic-unit-test-pepper",
  oauthCallbackUrl: origin + "/api/auth/oauth/callback",
  oauthProvider: {
    buildAuthorizeUrl: vi.fn(),
    exchangeCode: vi.fn(),
    fetchViewer: vi.fn(),
  },
} as const;

afterEach(() => {
  vi.clearAllMocks();
});

describe("API app assembly", () => {
  it("fails closed for missing pepper or a non-origin CORS value", () => {
    expect(() => buildApiApp({ ...options, sessionPepper: "" })).toThrow();
    expect(() => buildApiApp({ ...options, origin: "*" })).toThrow();
    expect(() => buildApiApp({ ...options, credentialEncryptionKey: "" })).toThrow();
  });

  it("preserves both single-user aliases, the discovery routes and legacy CORS", async () => {
    const app = buildApiApp({ mode: "single-user", db });
    try {
      for (const alias of ["/trpc", "/api/trpc"]) {
        const response = await app.inject({
          url: alias + "/health",
          headers: { origin: "https://local-ui.test", "x-user-id": "123" },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ result: { data: { status: "ok" } } });
        expect(response.headers["access-control-allow-origin"]).toBe("*");
      }
      expect((await app.inject("/docs")).statusCode).toBe(200);
      expect((await app.inject("/api/endpoints")).statusCode).toBe(200);
      expect((await app.inject("/api/auth/oauth/callback")).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("streams authorized workflows and releases the slot when the executor fails", async () => {
    const user = { id: 42, role: "member", name: "Synthetic" };
    const csrfToken = "synthetic-csrf-token";
    const session = { id: 12, csrfTokenHash: hashSecretToken(csrfToken, options.sessionPepper) };
    const credentialEncryptionKey = "a".repeat(64);
    const encryptedAccessToken = encryptGitHubAccessToken("gho_unit_test_token", credentialEncryptionKey);
    const select = vi.fn(() => ({
      from(table: unknown) {
        if (table === sessions) return { innerJoin: () => ({ where: async () => [{ user, session }] }) };
        if (table === userWatchedRepositories) {
          return { innerJoin: () => ({ where: () => ({ limit: async () => [{ repoId: 1 }] }) }) };
        }
        if (table === githubCredentials) {
          return {
            innerJoin: () => ({
              where: () => ({
                limit: async () => [{
                  encryptedAccessToken,
                  providerSubject: "42",
                  grantedScopes: "",
                  expiresAt: null,
                }],
              }),
            }),
          };
        }
        throw new Error("Unexpected table");
      },
    }));
    const update = vi.fn(() => ({
      set: () => ({ from: () => ({ where: () => ({ returning: async () => [{ user, session }] }) }) }),
    }));
    const workflow = vi.fn<NonNullable<ExternalServicesOverrides["runAgentWorkflow"]>>()
      .mockImplementationOnce(async (_db, _userId, _input, callbacks) => {
        const timestamp = new Date().toISOString();
        callbacks?.onEvent?.({ type: "init", data: { executionId: "fixture", timestamp } });
        callbacks?.onEvent?.({
          type: "complete",
          data: { executionId: "fixture", status: "failed", error: "synthetic executor failure", timestamp },
        });
        throw new Error("synthetic executor failure");
      })
      .mockImplementation(async (_db, _userId, _input, callbacks) => {
        callbacks?.onEvent?.({ type: "init", data: { executionId: "fixture", timestamp: new Date().toISOString() } });
        throw new Error("synthetic executor failure");
      });
    const app = buildApiApp({
      ...options,
      db: { select, update } as unknown as Db,
      credentialEncryptionKey,
      rateLimits: { maxConcurrentSsePerUser: 1 },
      externalServices: { runAgentWorkflow: workflow },
    });

    try {
      for (let run = 0; run < 2; run++) {
        const response = await app.inject({
          method: "POST",
          url: "/api/agent/workflow/stream",
          headers: { origin, "x-csrf-token": csrfToken, cookie: "devscope_session=" + "a".repeat(43) },
          payload: { repos: ["owner/repo"], analysisType: "single_repo" },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("text/event-stream");
        expect(response.headers["access-control-allow-origin"]).toBe(origin);
        const events = response.body.trim().split("\n\n").map((event) => JSON.parse(event.slice("data: ".length)));
        expect(events).toMatchObject([
          { type: "init", data: { executionId: "fixture" } },
          { type: "complete", data: { executionId: run === 0 ? "fixture" : "", status: "failed", error: "Workflow failed" } },
        ]);
        expect(response.body).not.toContain("synthetic executor failure");
      }
      expect(workflow).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("rejects beta method, route, origin and missing-cookie violations without touching the DB", async () => {
    const app = buildApiApp(options);
    try {
      for (const alias of ["/trpc", "/api/trpc"]) {
        const health = await app.inject({ url: alias + "/health", headers: { origin } });
        expect(health.statusCode).toBe(200);
        expect(health.headers["access-control-allow-origin"]).toBe(origin);
        const crossOriginHealth = await app.inject({
          url: alias + "/health",
          headers: { origin: "https://other.test" },
        });
        expect(crossOriginHealth.headers["access-control-allow-origin"]).toBeUndefined();
        expect((await app.inject(alias + "/")).statusCode).toBe(400);
        expect((await app.inject(alias + "/health,")).statusCode).toBe(400);
        expect((await app.inject(alias + "/health,greet")).statusCode).toBe(403);
        expect((await app.inject(alias + "/__proto__")).statusCode).toBe(403);
        expect((await app.inject({ method: "POST", url: alias + "/health" })).statusCode).toBe(405);
        expect((await app.inject({ method: "HEAD", url: alias + "/health" })).statusCode).toBe(405);
        expect((await app.inject({ method: "OPTIONS", url: alias + "/health" })).statusCode).toBe(405);
        expect((await app.inject({
          url: alias + "/getRepositories?userId=123",
          headers: { "x-user-id": "123", authorization: "Bearer synthetic" },
        })).statusCode).toBe(401);
      }
      const stream = "/api/agent/workflow/stream";
      const methodRejected = await app.inject(stream);
      expect(methodRejected.statusCode).toBe(405);
      expect(methodRejected.headers.allow).toBe("POST");
      expect((await app.inject({ method: "POST", url: stream, payload: {} })).statusCode).toBe(401);
      const start = "/api/auth/oauth/start";
      expect((await app.inject(start)).statusCode).toBe(405);
      expect((await app.inject({ method: "POST", url: start })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: start + "?invite=synthetic", headers: { origin } })).statusCode)
        .toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/auth/oauth/callback" })).statusCode).toBe(405);
      expect((await app.inject("/api/auth/logout")).statusCode).toBe(405);
      expect((await app.inject("/api/endpoints")).statusCode).toBe(404);
      expect(options.oauthProvider.buildAuthorizeUrl).not.toHaveBeenCalled();
      expect(options.oauthProvider.exchangeCode).not.toHaveBeenCalled();
      expect(options.oauthProvider.fetchViewer).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("invite beta route registry", () => {
  it("classifies every registered procedure and rejects every disabled route before DB access", async () => {
    // The runtime procedure registry is flat, while tRPC types it as a nested record.
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>;
    expect(Object.keys(procedures)).toHaveLength(78);
    expect(Object.keys(inviteBetaRouteRegistry).sort()).toEqual(Object.keys(procedures).sort());
    expect(Object.values(inviteBetaRouteRegistry).filter((entry) => entry.status === "admitted")).toHaveLength(77);
    expect(inviteBetaRouteRegistry.getRepositoryCount).toEqual({
      status: "admitted", kind: "query", auth: "authenticated",
    });
    expect(inviteBetaRouteRegistry["groups.getActivityDigest"]).toEqual({
      status: "admitted", kind: "query", auth: "authenticated",
    });
    expect(inviteBetaRouteRegistry.updateRepoPriority).toEqual({
      status: "admitted", kind: "mutation", auth: "authenticated",
    });

    expect(Object.entries(inviteBetaRouteRegistry).filter(([, entry]) => entry.status === "disabled").map(([path]) => path)).toEqual(["greet"]);

    const app = buildApiApp(options);
    try {
      for (const [path, entry] of Object.entries(inviteBetaRouteRegistry)) {
        if (entry.status === "admitted") {
          expect(entry.kind, path).toBe(procedures[path]._def.type);
          continue;
        }
        expect(entry.status, path).toBe("disabled");
        for (const prefix of ["/trpc", "/api/trpc"]) {
          for (const method of ["GET", "POST"] as const) {
            const response = await app.inject({
              method, url: prefix + "/" + path,
              headers: { origin, cookie: "devscope_session=" + "a".repeat(43) },
            });
            expect(response.statusCode, method + " " + prefix + "/" + path).toBe(403);
          }
        }
      }
    } finally {
      await app.close();
    }
  });

  it("dispatches nested array batches with wrapped inputs through either alias", async () => {
    const user = { id: 42, role: "member", name: "Synthetic" };
    const session = { id: 12, csrfTokenHash: "synthetic-test-hash" };
    const orderBy = vi.fn().mockResolvedValue([{ id: 7, name: "Owned group" }]);
    const select = vi.fn(() => ({
      from(table: unknown) {
        if (table === sessions) return { innerJoin: () => ({ where: async () => [{ user, session }] }) };
        if (table === repositoryGroups) return { where: () => ({ orderBy }) };
        throw new Error("Unexpected table");
      },
    }));
    const app = buildApiApp({ ...options, db: { select } as unknown as Db });
    const cookie = "devscope_session=" + "a".repeat(43);
    try {
      for (const prefix of ["/trpc", "/api/trpc"]) {
        const url = prefix + "/health,groupsQuery.searchGroups";
        const input = encodeURIComponent(JSON.stringify([{}, { input: { query: "Owned" } }]));
        const response = await app.inject({ url: url + "?input=" + input, headers: { cookie } });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject([
          { result: { data: { status: "ok" } } },
          { result: { data: [{ id: 7, name: "Owned group" }] } },
        ]);
        orderBy.mockClear();
        const forged = encodeURIComponent(JSON.stringify([{}, { json: { query: "Owned", userId: 8 } }]));
        expect((await app.inject({ url: url + "?input=" + forged, headers: { cookie } })).statusCode).toBe(403);
        expect(orderBy).not.toHaveBeenCalled();
      }
    } finally {
      await app.close();
    }
  });

  it("requires the configured Origin and a valid session CSRF token to write repository priority", async () => {
    const csrf = "synthetic-csrf-token";
    const user = { id: 42, role: "member", name: "Synthetic" };
    const session = { id: 12, csrfTokenHash: hashSecretToken(csrf, options.sessionPepper) };
    const select = () => ({
      from: () => ({ innerJoin: () => ({ where: async () => [{ user, session }] }) }),
    });
    const writePriority = vi.fn(async () => [{ repoId: 7 }]);
    const update = (table: unknown) => ({
      set: () => table === userWatchedRepositories
        ? { where: () => ({ returning: writePriority }) }
        : { from: () => ({ where: () => ({ returning: async () => [{ user, session }] }) }) },
    });
    const app = buildApiApp({ ...options, db: { select, update } as unknown as Db });
    const cookie = "devscope_session=" + "a".repeat(43);
    try {
      const request = {
        method: "POST", url: "/trpc/updateRepoPriority", payload: { repoId: 7, priority: 9 },
      } as const;
      for (const headers of [
        { cookie, "x-csrf-token": csrf },
        { cookie, origin },
        { cookie, origin, "x-csrf-token": "invalid" },
      ]) {
        expect((await app.inject({ ...request, headers })).statusCode).toBe(403);
      }
      expect(writePriority).not.toHaveBeenCalled();
      const response = await app.inject({ ...request, headers: { cookie, origin, "x-csrf-token": csrf } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ result: { data: { success: true, repoId: 7, priority: 9 } } });
      expect(writePriority).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("dispatches the three-segment admin query with an admin session on both aliases", async () => {
    const user = { id: 42, role: "admin", name: "Synthetic admin", accountStatus: "active" };
    const offset = vi.fn().mockResolvedValue([user]);
    const select = vi.fn(() => ({
      from(table: unknown) {
        if (table === sessions) {
          const session = { id: 12, csrfTokenHash: "synthetic-test-hash" };
          return { innerJoin: () => ({ where: async () => [{ user, session }] }) };
        }
        if (table === users) {
          return { leftJoin: () => ({ orderBy: () => ({ limit: () => ({ offset }) }) }) };
        }
        throw new Error("Unexpected table");
      },
    }));
    const app = buildApiApp({ ...options, db: { select } as unknown as Db });
    const cookie = "devscope_session=" + "a".repeat(43);
    try {
      for (const alias of ["/trpc", "/api/trpc"]) {
        const response = await app.inject({ url: alias + "/admin.users.list", headers: { cookie } });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ result: { data: [user] } });
      }
      expect(offset.mock.calls).toEqual([[0], [0]]);
    } finally {
      await app.close();
    }
  });

  it("preflights session discovery and direct reads before accessing the DB", async () => {
    const app = buildApiApp(options);
    const cookie = "devscope_session=" + "a".repeat(32);
    try {
      for (const url of ["/api/auth/me", "/api/workflow/status/exec-1", "/api/reports/exec-1"]) {
        const wrongMethod = await app.inject({ method: "POST", url, headers: { cookie } });
        expect(wrongMethod.statusCode).toBe(405);
        expect(wrongMethod.headers.allow).toBe("GET");
        const missing = await app.inject(url);
        expect(missing.statusCode).toBe(401);
        expect(missing.json()).toEqual({ error: "AUTHENTICATION_REQUIRED" });
        expect(missing.headers["cache-control"]).toBe("no-store");
        for (const invalid of ["a".repeat(31), "a".repeat(129), "a".repeat(31) + "!"]) {
          expect((await app.inject({ url, headers: { cookie: "devscope_session=" + invalid } })).statusCode)
            .toBe(401);
        }
        expect((await app.inject({ url, headers: { cookie, "x-user-id": "2" } })).statusCode).toBe(403);
        expect((await app.inject({ url: url + "?userId=2", headers: { cookie } })).statusCode).toBe(403);
      }
      for (const prefix of ["/api/workflow/status", "/api/reports"]) {
        for (const id of ["a..b", "..%2Fexec-1"]) {
          expect((await app.inject({ url: prefix + "/" + id, headers: { cookie } })).statusCode).toBe(400);
        }
      }
      for (const prefix of ["/trpc", "/api/trpc"]) {
        expect((await app.inject(prefix + "/groups.__proto__")).statusCode).toBe(403);
        expect((await app.inject(prefix + "/groups.getAll.extra")).statusCode).toBe(403);
        expect((await app.inject(prefix + "/admin.users.list.extra")).statusCode).toBe(400);
        expect((await app.inject(prefix + "/admin.users.__proto__")).statusCode).toBe(403);
        expect((await app.inject(prefix + "/admin.users.list")).statusCode).toBe(401);
        expect((await app.inject(prefix + "/groups.getAll")).statusCode).toBe(401);
        expect((await app.inject(prefix + "/groups.getActivityDigest")).statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it("rejects mixed credentials before any DB access, even with a malformed cookie or authorization header", async () => {
    const app = buildApiApp(options);
    const session = "devscope_session=" + "a".repeat(43);
    const authorization = "Bearer dsk_" + "b".repeat(43);
    try {
      for (const url of ["/api/auth/me", "/api/workflow/status/exec-1", "/api/reports/exec-1",
        "/trpc/getRepositories", "/api/trpc/getRepositories", "/api/auth/logout"]) {
        const method = url === "/api/auth/logout" ? "POST" : "GET";
        for (const headers of [
          { cookie: session, authorization },
          { cookie: "other=value; devscope_session=!", authorization },
          { cookie: session, authorization: "Bearer synthetic" },
          { authorization: "Bearer synthetic" },
        ]) {
          expect((await app.inject({ url, method, headers })).statusCode, url).toBe(401);
        }
      }
      for (const prefix of ["/trpc", "/api/trpc"]) {
        const response = await app.inject({
          method: "POST", url: prefix + "/updateRepoNote", headers: { cookie: session, authorization },
        });
        expect(response.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });
});
