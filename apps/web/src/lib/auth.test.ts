import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

describe("browser auth contract", () => {
  it("reads only the exact CSRF cookie, decoding once and preserving equals", async () => {
    const { readCsrfTokenFromCookie } = await import("./auth");
    expect(readCsrfTokenFromCookie("not_devscope_csrf=wrong; devscope_csrf=a%2Bb==; other=x"))
      .toBe("a+b==");
    expect(readCsrfTokenFromCookie("not_devscope_csrf=wrong")).toBeNull();
    expect(readCsrfTokenFromCookie("devscope_csrf=%bad")).toBeNull();
    expect(readCsrfTokenFromCookie("devscope_csrf=%0A")).toBeNull();
    expect(readCsrfTokenFromCookie("devscope_csrf=a; devscope_csrf=b")).toBeNull();
    expect(readCsrfTokenFromCookie()).toBeNull();
  });

  it("adds the current CSRF token without mutating supplied headers", async () => {
    const { buildClientWriteHeaders } = await import("./auth");
    const base = { "Content-Type": "application/json" };
    expect(buildClientWriteHeaders(base)).toEqual(base);
    vi.stubGlobal("document", { cookie: "devscope_csrf=csrf" });
    expect(buildClientWriteHeaders(base)).toEqual({ ...base, "x-csrf-token": "csrf" });
    expect(base).toEqual({ "Content-Type": "application/json" });
  });

  it.each([
    [404, {}, { mode: "single-user", authenticated: true, user: null }],
    [401, {}, { mode: "invite-beta", authenticated: false, user: null }],
    [200, { authenticated: true, user: { id: 11, role: "member", name: null } },
      { mode: "invite-beta", authenticated: true, user: { id: 11, role: "member", name: null } }],
    [200, { authenticated: true, user: { id: 12, role: "admin", name: "测试账号" } },
      { mode: "invite-beta", authenticated: true, user: { id: 12, role: "admin", name: "测试账号" } }],
  ])("classifies /me HTTP %i", async (status, body, expected) => {
    const { fetchAuthSession } = await import("./auth");
    const fetchMock = vi.fn().mockResolvedValue(Response.json(body, { status }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchAuthSession()).toEqual(expected);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/auth/me", {
      credentials: "include", cache: "no-store",
    });
  });

  it("fails closed on HTTP 500, unexpected status, malformed session, or network failure", async () => {
    const { fetchAuthSession } = await import("./auth");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "INTERNAL" }, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ authenticated: true }))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 4; i++) await expect(fetchAuthSession()).rejects.toThrow();
  });

  it("posts the invitation only in JSON, never in the URL", async () => {
    const { startGitHubOAuth } = await import("./auth");
    const authorizeUrl = "https://github.com/login/oauth/authorize?state=test";
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ authorizeUrl, state: "test" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await startGitHubOAuth("invite+secret")).toBe(authorizeUrl);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/auth/oauth/start", {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
      body: '{"inviteToken":"invite+secret"}',
    });
  });

  it.each(["javascript:alert(1)", "/relative", "not a url"])("rejects unsafe authorization URL %s", async (authorizeUrl) => {
    const { startGitHubOAuth } = await import("./auth");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ authorizeUrl })));
    await expect(startGitHubOAuth()).rejects.toThrow();
  });

  it("encodes callback parameters and sends logout with CSRF", async () => {
    const { completeGitHubOAuthCallback, logoutSession } = await import("./auth");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ authenticated: true, csrfToken: "csrf" }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { cookie: "devscope_csrf=csrf" });
    await completeGitHubOAuthCallback("a&b", "c=d");
    await logoutSession();
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/auth/oauth/callback?code=a%26b&state=c%3Dd", {
      credentials: "include", cache: "no-store",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/auth/logout", {
      method: "POST", credentials: "include", headers: { "x-csrf-token": "csrf" },
    });
  });

  it("shows a localized backend error without exposing an arbitrary backend string", async () => {
    const { completeGitHubOAuthCallback, formatAuthErrorMessage } = await import("./auth");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      error: "INVITE_EXPIRED",
    }, { status: 403 })));
    await expect(completeGitHubOAuthCallback("code", "state")).rejects.toThrow("邀请码已过期");
    expect(formatAuthErrorMessage("arbitrary server detail")).not.toContain("arbitrary server detail");
  });

  it("shows a bound-account message when OAuth returns INVITE_BOUND_MISMATCH", async () => {
    const { completeGitHubOAuthCallback } = await import("./auth");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      error: "INVITE_BOUND_MISMATCH",
    }, { status: 403 })));
    await expect(completeGitHubOAuthCallback("code", "state")).rejects.toThrow("邀请码已绑定其他 GitHub 账号");
  });

  it.each([
    ["UNAUTHORIZED", "登录已失效"],
    ["FORBIDDEN", "没有权限"],
    ["PRECONDITION_FAILED", "需要 GitHub 授权"],
    ["TOO_MANY_REQUESTS", "请求过于频繁"],
  ])("localizes tRPC error %s", async (code, message) => {
    const { formatTrpcAuthErrorMessage } = await import("./auth");
    expect(formatTrpcAuthErrorMessage(code, "Backend detail")).toContain(message);
  });

  it("shows the fallback for other tRPC errors", async () => {
    const { formatTrpcAuthErrorMessage } = await import("./auth");
    expect(formatTrpcAuthErrorMessage("INTERNAL_SERVER_ERROR", "Backend detail")).toBe("Backend detail");
    expect(formatTrpcAuthErrorMessage()).toBe("操作未完成，请稍后重试。");
  });

  it("clears only user-scoped workflow session storage keys", async () => {
    const { clearUserWorkflowSessionStorage } = await import("./auth");
    const keys = new Set([
      "devscope:workflow:health",
      "devscope:workflow:user:1:health",
      "devscope:workflow:user:1:report",
      "devscope:workflow:user:2:health",
      "devscope:workflow:user-settings",
      "other:devscope:workflow:user:1:health",
    ]);
    clearUserWorkflowSessionStorage({
      get length() { return keys.size; },
      key: (index) => Array.from(keys)[index] ?? null,
      removeItem: (key) => { keys.delete(key); },
    });
    expect([...keys]).toEqual([
      "devscope:workflow:health",
      "devscope:workflow:user-settings",
      "other:devscope:workflow:user:1:health",
    ]);
  });

  it("tolerates denied access to session storage", async () => {
    const { clearUserWorkflowSessionStorage } = await import("./auth");
    vi.stubGlobal("window", {
      get sessionStorage() { throw new Error("Storage is disabled"); },
    });
    expect(() => clearUserWorkflowSessionStorage()).not.toThrow();
  });

  it("does not retry failed auth queries and keeps three retries for other failures", async () => {
    const { TRPCProvider } = await import("@/components/providers");
    const { useQueryClient } = await import("@tanstack/react-query");
    const { TRPCClientError } = await import("@trpc/client");
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    vi.stubGlobal("React", React);

    function CheckRetryPolicy() {
      const retry = useQueryClient().getDefaultOptions().queries?.retry;
      if (typeof retry !== "function") throw new Error("Expected query retry policy");

      for (const [code, httpStatus, rpcCode] of [
        ["UNAUTHORIZED", 401, -32001],
        ["FORBIDDEN", 403, -32003],
        ["PRECONDITION_FAILED", 412, -32012],
      ] as const) {
        const error = TRPCClientError.from({
          error: { code: rpcCode, message: code, data: { code, httpStatus } },
        });
        expect(retry(0, error)).toBe(false);
      }
      const networkError = TRPCClientError.from(new TypeError("fetch failed"));
      expect(retry(2, networkError)).toBe(true);
      expect(retry(3, networkError)).toBe(false);
      return null;
    }

    renderToStaticMarkup(React.createElement(TRPCProvider, null, React.createElement(CheckRetryPolicy)));
  });
});
