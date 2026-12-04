import { describe, expect, it } from "vitest";
import {
  decryptGitHubAccessToken,
  encryptGitHubAccessToken,
  GitHubCredentialConfigError,
  GitHubCredentialDecryptError,
  parseCredentialEncryptionKey,
} from "./github-credentials";

const key = Buffer.alloc(32, 251);
const token = "synthetic-github-token";

describe("GitHub credential encryption", () => {
  it.each([key, key.toString("hex"), key.toString("base64"), key.toString("base64url")])(
    "round-trips with a 32-byte key in a supported encoding",
    (encodedKey) => {
      expect(parseCredentialEncryptionKey(encodedKey)).toEqual(key);
      const encrypted = encryptGitHubAccessToken(token, encodedKey);
      expect(encrypted).not.toContain(token);
      expect(decryptGitHubAccessToken(encrypted, key)).toBe(token);
    },
  );

  it("generates a fresh 12-byte IV for each encryption", () => {
    const first = encryptGitHubAccessToken(token, key).split(":")[1];
    const second = encryptGitHubAccessToken(token, key).split(":")[1];
    expect(Buffer.from(first, "base64url")).toHaveLength(12);
    expect(first).not.toBe(second);
  });

  it("rejects tampered ciphertext and malformed envelopes", () => {
    const [version, iv, tag, encrypted] = encryptGitHubAccessToken(token, key).split(":");
    const tampered = Buffer.from(encrypted, "base64url");
    tampered[0] ^= 1;
    const changed = [version, iv, tag, tampered.toString("base64url")].join(":");
    for (const invalid of [changed, `v2:${iv}:${tag}:${encrypted}`, `v1:${iv}:${tag}=:${encrypted}`, ""]) {
      expect(() => decryptGitHubAccessToken(invalid, key)).toThrow(GitHubCredentialDecryptError);
    }
  });

  it("rejects a different valid key", () => {
    const encrypted = encryptGitHubAccessToken(token, key);
    expect(() => decryptGitHubAccessToken(encrypted, Buffer.alloc(32, 1)))
      .toThrow(GitHubCredentialDecryptError);
  });

  it.each([Buffer.alloc(31), "not a key", "ab".repeat(31), Buffer.alloc(33).toString("base64"), key.toString("base64") + "="])(
    "rejects an invalid key encoding or length",
    (invalidKey) => {
      expect(() => parseCredentialEncryptionKey(invalidKey)).toThrow(GitHubCredentialConfigError);
    },
  );

  it("rejects a blank access token", () => {
    expect(() => encryptGitHubAccessToken("  ", key)).toThrow(GitHubCredentialConfigError);
  });
});
