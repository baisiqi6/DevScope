import { z } from "zod";
import type { GitHubOAuthProvider } from "./auth-routes";

export interface GitHubOAuthHttpProviderOptions {
  clientId: string;
  clientSecret: string;
  authorizeBaseUrl?: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const nonBlankString = z.string().refine((value) => value.trim().length > 0);
const tokenResponse = z.object({
  access_token: nonBlankString,
  scope: z.unknown(),
  error: z.never().optional(),
});
const viewerResponse = z.object({
  id: z.union([z.number().int().positive().safe(), z.string().regex(/^[0-9]+$/)]),
  login: nonBlankString,
  name: z.unknown(),
  email: z.unknown(),
});

function parseHttpUrl(value: string, option: string): URL {
  if (URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  }
  throw new Error(`GitHub OAuth ${option} must be a valid HTTP(S) URL`);
}

export function createGitHubOAuthProvider({
  clientId,
  clientSecret,
  authorizeBaseUrl = "https://github.com/login/oauth/authorize",
  tokenUrl = "https://github.com/login/oauth/access_token",
  apiBaseUrl = "https://api.github.com",
  timeoutMs = 15_000,
  fetchImpl = globalThis.fetch,
}: GitHubOAuthHttpProviderOptions): GitHubOAuthProvider {
  if (!clientId.trim() || !clientSecret.trim()) {
    throw new Error("GitHub OAuth client ID and client secret are required");
  }
  const authorizeUrl = parseHttpUrl(authorizeBaseUrl, "authorizeBaseUrl");
  const tokenEndpoint = parseHttpUrl(tokenUrl, "tokenUrl").href;
  const viewerUrl = parseHttpUrl(apiBaseUrl, "apiBaseUrl");
  viewerUrl.pathname = viewerUrl.pathname.replace(/\/+$/, "") + "/user";

  async function requestJson(url: string, init: RequestInit, operation: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Unexpected GitHub HTTP status");
      }
      return await response.json();
    } catch {
      // Fetch errors and GitHub response bodies can contain credentials.
      const result = controller.signal.aborted ? "timed out" : "failed";
      throw new Error(`GitHub OAuth ${operation} ${result}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    buildAuthorizeUrl({ state, codeChallenge, redirectUri, scope }) {
      const url = new URL(authorizeUrl);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      const requestedScope = scope.trim();
      if (requestedScope) {
        url.searchParams.set("scope", requestedScope);
      } else {
        url.searchParams.delete("scope");
      }
      return url.href;
    },
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const body = tokenResponse.safeParse(await requestJson(tokenEndpoint, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        }),
      }, "token exchange"));
      if (!body.success) throw new Error("GitHub OAuth token exchange failed");

      return {
        accessToken: body.data.access_token,
        grantedScope: typeof body.data.scope === "string" ? body.data.scope : "",
      };
    },
    async fetchViewer({ accessToken }) {
      const body = viewerResponse.safeParse(await requestJson(viewerUrl.href, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "DevScope",
        },
      }, "viewer request"));
      if (!body.success) throw new Error("GitHub OAuth viewer request failed");

      const { id, login, name, email } = body.data;
      return {
        id,
        login,
        name: typeof name === "string" ? name : null,
        email: typeof email === "string" ? email : null,
      };
    },
  };
}
