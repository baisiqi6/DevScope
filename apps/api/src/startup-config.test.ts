import { createDb } from "@devscope/db";
import { describe, expect, it } from "vitest";
import { resolveApiAppOptions } from "./startup-config";

const db = createDb();
const origin = "https://devscope.example";
const key = Buffer.alloc(32, 1);
const inviteEnv = {
  API_AUTH_MODE: "invite-beta",
  APP_ORIGIN: origin,
  SESSION_PEPPER: "test-session-pepper",
  GITHUB_CREDENTIAL_ENCRYPTION_KEY: key.toString("base64"),
  GITHUB_OAUTH_CLIENT_ID: "test-client-id",
  GITHUB_OAUTH_CLIENT_SECRET: "test-client-secret",
};

describe("API startup configuration", () => {
  it.each([undefined, "", "single-user"])("resolves mode %j to single-user without OAuth configuration", (mode) => {
    expect(resolveApiAppOptions({
      API_AUTH_MODE: mode,
      APP_ORIGIN: "invalid",
      GITHUB_CREDENTIAL_ENCRYPTION_KEY: "invalid",
      COOKIE_SECURE: "invalid",
    }, db)).toEqual({ mode: "single-user", db });
  });

  it.each(["INVITE-BETA", "  ", " single-user ", " invite-beta "])("rejects invalid auth mode %j", (API_AUTH_MODE) => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, API_AUTH_MODE }, db))
      .toThrow("API_AUTH_MODE must be single-user or invite-beta");
  });

  it.each([
    "APP_ORIGIN",
    "SESSION_PEPPER",
    "GITHUB_CREDENTIAL_ENCRYPTION_KEY",
    "GITHUB_OAUTH_CLIENT_ID",
    "GITHUB_OAUTH_CLIENT_SECRET",
  ] as const)("requires %s", (name) => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, [name]: undefined }, db)).toThrow(name);
    expect(() => resolveApiAppOptions({ ...inviteEnv, [name]: " \t " }, db)).toThrow(name);
  });

  it.each([
    "devscope.example",
    "ftp://devscope.example",
    `${origin}/`,
    `${origin}/path`,
    `${origin}?query=value`,
    `${origin}#fragment`,
    `${origin}:443`,
    ` ${origin}`,
    `${origin},https://other.example`,
    "https://user:password@devscope.example",
  ])("rejects invalid APP_ORIGIN %j", (APP_ORIGIN) => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN }, db)).toThrow("APP_ORIGIN");
  });

  it("rejects short peppers and invalid keys without including their values", () => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, SESSION_PEPPER: "  short-pepper  " }, db))
      .toThrow("SESSION_PEPPER must contain at least 16 characters");
    expect(() => resolveApiAppOptions({ ...inviteEnv, GITHUB_CREDENTIAL_ENCRYPTION_KEY: "invalid-key-value" }, db))
      .toThrow("GITHUB_CREDENTIAL_ENCRYPTION_KEY must encode a 32-byte key");
  });

  it.each([
    "",
    "https://other.example/auth/callback",
    "http://devscope.example/auth/callback",
    "https://devscope.example:8443/auth/callback",
    "https://user:password@devscope.example/auth/callback",
    "https://@devscope.example/auth/callback",
    `${origin}/auth/callback#fragment`,
    `${origin}/auth/callback#`,
    "ftp://devscope.example/auth/callback",
    "/auth/callback",
  ])("rejects invalid GITHUB_OAUTH_CALLBACK_URL %j", (GITHUB_OAUTH_CALLBACK_URL) => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, GITHUB_OAUTH_CALLBACK_URL }, db))
      .toThrow("GITHUB_OAUTH_CALLBACK_URL");
  });

  it.each([
    "repo", "REPO", "delete_repo", "repo:status", "read:repo_hook", "write:org", "admin:org",
    "public_repo", "user", "user:follow", "notifications", "gist", "unexpected",
  ])("rejects unsupported GitHub scope %s", (scope) => {
    expect(() => resolveApiAppOptions({
      ...inviteEnv, GITHUB_OAUTH_ALLOWED_SCOPES: `read:user, ${scope}`,
    }, db)).toThrow("GITHUB_OAUTH_ALLOWED_SCOPES");
  });

  it.each([origin, "https://localhost:3000"])(
    "rejects explicit insecure cookies for %s",
    (APP_ORIGIN) => {
      expect(() => resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN, COOKIE_SECURE: "false" }, db))
        .toThrow("COOKIE_SECURE");
    },
  );

  describe.each(["http://devscope.example", "http://192.168.1.10:3000", "http://localhost.example"])(
    "non-loopback APP_ORIGIN %s",
    (APP_ORIGIN) => {
      it.each([undefined, "true", "false"])("rejects HTTP with COOKIE_SECURE=%j", (COOKIE_SECURE) => {
        expect(() => resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN, COOKIE_SECURE }, db)).toThrow("APP_ORIGIN");
      });
    },
  );

  it.each(["", "yes", "1", "False"])("rejects invalid COOKIE_SECURE %j", (COOKIE_SECURE) => {
    expect(() => resolveApiAppOptions({ ...inviteEnv, COOKIE_SECURE }, db)).toThrow("COOKIE_SECURE");
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3000"])(
    "allows disabling secure cookies for %s and defaults them based on HTTP",
    (APP_ORIGIN) => {
      expect(resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN }, db)).toMatchObject({ cookieSecure: false });
      expect(resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN, COOKIE_SECURE: "false" }, db))
        .toMatchObject({ cookieSecure: false });
      expect(resolveApiAppOptions({ ...inviteEnv, APP_ORIGIN, COOKIE_SECURE: "true" }, db))
        .toMatchObject({ cookieSecure: true });
    },
  );

  it("assembles invite-beta with no requested scopes, a same-origin callback, and secure cookies by default", () => {
    const options = resolveApiAppOptions(inviteEnv, db);
    expect(options.db).toBe(db);
    expect(options).toMatchObject({
      mode: "invite-beta",
      origin,
      sessionPepper: inviteEnv.SESSION_PEPPER,
      credentialEncryptionKey: key,
      oauthCallbackUrl: `${origin}/auth/callback`,
      allowedScopes: [],
      cookieSecure: true,
    });
  });

  it("assembles a working provider with the configured client, callback, and read-only scopes", () => {
    const callback = `${origin}/custom/callback?source=devscope`;
    const options = resolveApiAppOptions({
      ...inviteEnv,
      GITHUB_OAUTH_CALLBACK_URL: callback,
      GITHUB_OAUTH_ALLOWED_SCOPES: "READ:USER, user:email\n read:user",
      COOKIE_SECURE: "true",
    }, db);

    expect(options.mode).toBe("invite-beta");
    if (options.mode !== "invite-beta") throw new Error("Expected invite-beta configuration");
    expect(options.allowedScopes).toEqual(["read:user", "user:email"]);
    expect(options.oauthCallbackUrl).toBe(callback);
    const url = new URL(options.oauthProvider.buildAuthorizeUrl({
      state: "test-state",
      codeChallenge: "test-challenge",
      redirectUri: options.oauthCallbackUrl,
      scope: options.allowedScopes?.join(" ") ?? "",
    }));
    expect(url.searchParams.get("client_id")).toBe(inviteEnv.GITHUB_OAUTH_CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(callback);
    expect(url.searchParams.get("scope")).toBe("read:user user:email");
    expect(url.href).not.toContain(inviteEnv.GITHUB_OAUTH_CLIENT_SECRET);
  });
});
