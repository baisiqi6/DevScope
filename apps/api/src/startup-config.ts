import { parseCredentialEncryptionKey, type Db } from "@devscope/db";
import type { buildApiApp } from "./app";
import { createGitHubOAuthProvider } from "./github-oauth-provider";

const readOnlyIdentityScopes = new Set(["read:user", "user:email"]);

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

function parseAppOrigin(value: string): URL {
  if (URL.canParse(value)) {
    const url = new URL(value);
    if ((url.protocol === "https:" || isLoopbackHttp(url)) && url.origin === value) return url;
  }
  throw new Error("APP_ORIGIN must be a single HTTPS origin or HTTP origin on localhost or 127.0.0.1");
}

function parseCallbackUrl(value: string, origin: string): string {
  // The parsed username, password and hash are empty even when their delimiters are present.
  if (!/^https?:\/\/[^\s@/\\?#]+(?=[/?]|$)/i.test(value) || value.includes("#") ||
      !URL.canParse(value) || new URL(value).origin !== origin) {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL must be an HTTP(S) URL on APP_ORIGIN without userinfo or a fragment");
  }
  return value;
}

function parseCookieSecure(value: string | undefined, origin: URL): boolean {
  if (value === undefined) return !isLoopbackHttp(origin);
  if (value === "true") return true;
  if (value === "false" && isLoopbackHttp(origin)) return false;
  throw new Error("COOKIE_SECURE must be true or false, with false allowed only for localhost or 127.0.0.1 over HTTP");
}

export function resolveApiAppOptions(env: NodeJS.ProcessEnv, db: Db): Parameters<typeof buildApiApp>[0] {
  const rawMode = env.API_AUTH_MODE || "single-user";
  if (rawMode === "single-user") return { mode: "single-user", db };
  if (rawMode !== "invite-beta") throw new Error("API_AUTH_MODE must be single-user or invite-beta");

  const origin = parseAppOrigin(requireEnv(env, "APP_ORIGIN"));
  const sessionPepper = requireEnv(env, "SESSION_PEPPER");
  if (sessionPepper.trim().length < 16) throw new Error("SESSION_PEPPER must contain at least 16 characters");

  const rawKey = requireEnv(env, "GITHUB_CREDENTIAL_ENCRYPTION_KEY");
  let credentialEncryptionKey: Buffer;
  try {
    credentialEncryptionKey = parseCredentialEncryptionKey(rawKey);
  } catch {
    throw new Error("GITHUB_CREDENTIAL_ENCRYPTION_KEY must encode a 32-byte key");
  }

  const clientId = requireEnv(env, "GITHUB_OAUTH_CLIENT_ID");
  const clientSecret = requireEnv(env, "GITHUB_OAUTH_CLIENT_SECRET");
  const oauthCallbackUrl = parseCallbackUrl(
    env.GITHUB_OAUTH_CALLBACK_URL ?? `${origin.origin}/auth/callback`,
    origin.origin,
  );
  const allowedScopes = [...new Set(env.GITHUB_OAUTH_ALLOWED_SCOPES?.toLowerCase().split(/[\s,]+/).filter(Boolean))];
  if (allowedScopes.some((scope) => !readOnlyIdentityScopes.has(scope))) {
    throw new Error("GITHUB_OAUTH_ALLOWED_SCOPES may only include read:user and user:email");
  }
  const cookieSecure = parseCookieSecure(env.COOKIE_SECURE, origin);

  return {
    mode: "invite-beta",
    db,
    origin: origin.origin,
    sessionPepper,
    credentialEncryptionKey,
    oauthCallbackUrl,
    oauthProvider: createGitHubOAuthProvider({ clientId, clientSecret }),
    allowedScopes,
    cookieSecure,
  };
}
