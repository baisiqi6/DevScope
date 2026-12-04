import { describe, expect, it, vi } from "vitest";
import { createGitHubOAuthProvider } from "./github-oauth-provider";

const credentials = { clientId: "test-client", clientSecret: "test-secret" };
const exchangeInput = {
  code: "test-code",
  codeVerifier: "test-pkce-verifier",
  redirectUri: "https://devscope.example/auth/callback",
};
const viewerInput = { accessToken: "test-access-token" };

describe("GitHub OAuth HTTP provider", () => {
  it.each([
    { clientId: "  " },
    { clientSecret: "\t" },
    { authorizeBaseUrl: "file:///authorize" },
    { tokenUrl: "not a URL" },
    { apiBaseUrl: "ftp://example.com" },
  ])("rejects invalid options %j", (options) => {
    expect(() => createGitHubOAuthProvider({ ...credentials, ...options })).toThrow();
  });

  it("builds GitHub's authorize URL with S256 and encoded inputs", () => {
    const provider = createGitHubOAuthProvider(credentials);
    const url = new URL(provider.buildAuthorizeUrl({
      state: "test+/=&",
      codeChallenge: "test-challenge",
      redirectUri: exchangeInput.redirectUri,
      scope: "read:user user:email",
    }));

    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: credentials.clientId,
      redirect_uri: exchangeInput.redirectUri,
      state: "test+/=&",
      code_challenge: "test-challenge",
      code_challenge_method: "S256",
      scope: "read:user user:email",
    });
  });

  it("omits blank scope and preserves unrelated parameters on a custom authorize endpoint", () => {
    const provider = createGitHubOAuthProvider({
      ...credentials,
      authorizeBaseUrl: "http://localhost/authorize?prompt=consent&scope=repo",
    });
    const url = new URL(provider.buildAuthorizeUrl({
      state: "test-state",
      codeChallenge: "test-challenge",
      redirectUri: exchangeInput.redirectUri,
      scope: " \t ",
    }));

    expect(url.origin + url.pathname).toBe("http://localhost/authorize");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.has("scope")).toBe(false);
  });

  it("exchanges the code by POSTing JSON with the PKCE verifier", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ access_token: viewerInput.accessToken, scope: "read:user" }),
    );
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

    await expect(provider.exchangeCode(exchangeInput)).resolves.toEqual({
      accessToken: viewerInput.accessToken,
      grantedScope: "read:user",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://github.com/login/oauth/access_token",
      expect.objectContaining({
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      code: exchangeInput.code,
      redirect_uri: exchangeInput.redirectUri,
      code_verifier: exchangeInput.codeVerifier,
    });
  });

  it.each([undefined, 123])("defaults a missing or non-string scope (%s) to empty", async (scope) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ access_token: viewerInput.accessToken, scope }),
    );
    const tokenUrl = "http://localhost/token";
    const provider = createGitHubOAuthProvider({ ...credentials, tokenUrl, fetchImpl });

    await expect(provider.exchangeCode(exchangeInput)).resolves.toEqual({
      accessToken: viewerInput.accessToken,
      grantedScope: "",
    });
    expect(fetchImpl).toHaveBeenCalledWith(tokenUrl, expect.anything());
  });

  const upstreamMessage = [credentials.clientSecret, exchangeInput.code, viewerInput.accessToken].join(" ");

  it.each([
    ["non-2xx status", () => new Response(upstreamMessage, { status: 400, statusText: upstreamMessage })],
    ["OAuth error", () => Response.json({ error: upstreamMessage, access_token: viewerInput.accessToken })],
    ["null OAuth error", () => Response.json({ error: null, access_token: viewerInput.accessToken })],
    ["missing token", () => Response.json({ detail: upstreamMessage })],
    ["non-string token", () => Response.json({ access_token: 123 })],
    ["blank token", () => Response.json({ access_token: "  " })],
    ["invalid JSON", () => new Response(upstreamMessage)],
    ["invalid body shape", () => Response.json(null)],
  ] as const)("rejects %s with a static token exchange error", async (_reason, response) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response());
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

    await expect(provider.exchangeCode(exchangeInput)).rejects.toEqual(new Error("GitHub OAuth token exchange failed"));
  });

  it("replaces a fetch rejection without preserving upstream credentials as a cause", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error(upstreamMessage));
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });
    const error: unknown = await provider.exchangeCode(exchangeInput).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", "GitHub OAuth token exchange failed");
    expect(error).not.toHaveProperty("cause");
  });

  it("aborts token exchange after the configured timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(upstreamMessage)), { once: true });
      }));
      const provider = createGitHubOAuthProvider({ ...credentials, timeoutMs: 50, fetchImpl });
      const result = expect(provider.exchangeCode(exchangeInput)).rejects.toThrow("GitHub OAuth token exchange timed out");

      await vi.advanceTimersByTimeAsync(49);
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([42, "9007199254740993"])("fetches and preserves viewer ID %s", async (id) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ id, login: "octocat", name: "Octocat", email: "octocat@example.com" }),
    );
    const provider = createGitHubOAuthProvider({
      ...credentials,
      apiBaseUrl: "https://github.example/api/v3/",
      fetchImpl,
    });

    await expect(provider.fetchViewer(viewerInput)).resolves.toEqual({
      id, login: "octocat", name: "Octocat", email: "octocat@example.com",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://github.example/api/v3/user",
      expect.objectContaining({
        method: "GET",
        headers: {
          Authorization: `Bearer ${viewerInput.accessToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "DevScope",
        },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("returns null for missing or non-string optional viewer fields", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 42, login: "octocat", email: 12 }));
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

    await expect(provider.fetchViewer(viewerInput)).resolves.toEqual({
      id: 42, login: "octocat", name: null, email: null,
    });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.github.com/user", expect.anything());
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "", "1e3", "1\n", " 1", "abc", null])(
    "rejects invalid viewer ID %j",
    async (id) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id, login: "octocat" }));
      const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

      await expect(provider.fetchViewer(viewerInput)).rejects.toThrow("GitHub OAuth viewer request failed");
    },
  );

  it.each([undefined, "", " \t", 123])("rejects invalid viewer login %j", async (login) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 42, login }));
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

    await expect(provider.fetchViewer(viewerInput)).rejects.toThrow("GitHub OAuth viewer request failed");
  });

  it("replaces a non-2xx viewer response with an error that omits the token", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(upstreamMessage, { status: 401, statusText: upstreamMessage }),
    );
    const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });

    await expect(provider.fetchViewer(viewerInput)).rejects.toEqual(new Error("GitHub OAuth viewer request failed"));
  });

  it("keeps the default 15-second timeout active until the viewer response body is read", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error(upstreamMessage)), { once: true });
          },
        });
        return new Response(body);
      });
      const provider = createGitHubOAuthProvider({ ...credentials, fetchImpl });
      const result = expect(provider.fetchViewer(viewerInput)).rejects.toThrow("GitHub OAuth viewer request timed out");

      await vi.advanceTimersByTimeAsync(14_999);
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });
});
