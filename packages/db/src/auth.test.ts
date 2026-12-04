import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  completeGitHubOAuthLogin,
  computePkceChallengeS256,
  consumeOAuthState,
  createOAuthState,
  generateOpaqueToken,
  hashSecretToken,
  verifySecretTokenHash,
} from "./auth";
import * as schema from "./schema";

describe("auth token primitives", () => {
  it("generates independent base64url tokens with at least 256 random bits", () => {
    const tokens = Array.from({ length: 32 }, () => generateOpaqueToken());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
    }
    expect(Buffer.from(generateOpaqueToken(64), "base64url")).toHaveLength(64);
    expect(() => generateOpaqueToken(31)).toThrow();
    expect(() => generateOpaqueToken(32.5)).toThrow();
  });

  it("rejects empty secrets and produces a deterministic, pepper-specific HMAC", () => {
    const token = "The quick brown fox jumps over the lazy dog";
    const digest = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8";
    expect(hashSecretToken(token, "key")).toBe(digest);
    expect(hashSecretToken(token, "key")).toBe(digest);
    expect(hashSecretToken(token, "other")).not.toBe(digest);
    expect(() => hashSecretToken(token, "")).toThrow();
    expect(() => hashSecretToken("", "key")).toThrow();
  });

  it("verifies equal digests and rejects mismatches, malformed digests and empty inputs", () => {
    const digest = hashSecretToken("some-token", "key");
    expect(verifySecretTokenHash("some-token", digest, "key")).toBe(true);
    expect(verifySecretTokenHash("other-token", digest, "key")).toBe(false);
    expect(verifySecretTokenHash("some-token", digest, "other")).toBe(false);
    expect(verifySecretTokenHash("some-token", digest.slice(1), "key")).toBe(false);
    expect(verifySecretTokenHash("some-token", "z".repeat(64), "key")).toBe(false);
    expect(verifySecretTokenHash("some-token", digest, "")).toBe(false);
    expect(verifySecretTokenHash("", digest, "key")).toBe(false);
  });

  it("matches the RFC 7636 Appendix B S256 vector", () => {
    expect(computePkceChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
      .toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("auth store rejection contracts", () => {
  it("returns null when the atomic OAuth consume matches no row", async () => {
    const pool = new pg.Pool();
    const query = vi.spyOn(pool, "query").mockImplementation(async () => ({ rows: [] }));
    const db = drizzle(pool, { schema });

    await expect(consumeOAuthState(db, {
      pepper: "test-pepper",
      state: "test-state",
      browserBindingToken: "test-binding",
    })).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("does not forward a database error containing OAuth verifier parameters", async () => {
    const pool = new pg.Pool();
    vi.spyOn(pool, "query").mockRejectedValue(new Error("sensitive database error"));
    const db = drizzle(pool, { schema });
    const started = createOAuthState(db, { pepper: "test-pepper" });
    await expect(started).rejects.toMatchObject({
      name: "AuthStoreError",
      code: "OAUTH_STATE_STORAGE_FAILED",
      message: "OAUTH_STATE_STORAGE_FAILED",
    });
    await expect(started).rejects.not.toHaveProperty("cause");
  });

  it("rejects a blank stable provider subject before accessing the database", async () => {
    const pool = new pg.Pool();
    const connect = vi.spyOn(pool, "connect");
    const db = drizzle(pool, { schema });
    await expect(completeGitHubOAuthLogin(db, {
      pepper: "test-pepper",
      providerSubject: "   ",
      grantedScopes: "",
    })).rejects.toMatchObject({ name: "AuthStoreError", code: "INVALID_PROVIDER_SUBJECT" });
    expect(connect).not.toHaveBeenCalled();
  });
});
