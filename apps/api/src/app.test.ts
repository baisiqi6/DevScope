import type { Db } from "@devscope/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApiApp } from "./app";

vi.mock("./env", () => { throw new Error("App assembly must not load the process environment"); });

const origin = "https://devscope.test";
const db = new Proxy({} as Db, {
  get() {
    throw new Error("This request must not access the database");
  },
});
const options = {
  mode: "invite-beta-slice1",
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
