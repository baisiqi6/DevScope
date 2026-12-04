import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import type { Db } from "./index";
import { githubCredentials, users, type GitHubCredential } from "./schema";

export class GitHubCredentialConfigError extends Error {
  constructor(message = "GitHub 凭据加密密钥必须是 32 字节") {
    super(message);
    this.name = "GitHubCredentialConfigError";
  }
}

export class GitHubCredentialDecryptError extends Error {
  constructor() {
    super("无法解密 GitHub 凭据");
    this.name = "GitHubCredentialDecryptError";
  }
}

export function parseCredentialEncryptionKey(key: string | Buffer): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length === 32) return key;
  } else if (/^[a-f0-9]{64}$/i.test(key)) {
    return Buffer.from(key, "hex");
  } else if (/^(?:[A-Za-z0-9+/]{43}|[A-Za-z0-9_-]{43})=?$/.test(key)) {
    const bytes = Buffer.from(key, "base64");
    const unpadded = key.replace(/=$/, "");
    if (bytes.length === 32 && (
      bytes.toString("base64url") === unpadded ||
      bytes.toString("base64").slice(0, -1) === unpadded
    )) {
      return bytes;
    }
  }
  throw new GitHubCredentialConfigError();
}

export function encryptGitHubAccessToken(plaintext: string, key: string | Buffer): string {
  if (!plaintext.trim()) throw new GitHubCredentialConfigError("GitHub access token 不能为空");

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", parseCredentialEncryptionKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(":");
}

function decodeEnvelopePart(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new GitHubCredentialDecryptError();
  const bytes = Buffer.from(part, "base64url");
  if (bytes.toString("base64url") !== part) throw new GitHubCredentialDecryptError();
  return bytes;
}

export function decryptGitHubAccessToken(ciphertext: string, key: string | Buffer): string {
  const encryptionKey = parseCredentialEncryptionKey(key);
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") throw new GitHubCredentialDecryptError();

  const [, encodedIv, encodedTag, encodedToken] = parts;
  const iv = decodeEnvelopePart(encodedIv);
  const tag = decodeEnvelopePart(encodedTag);
  const token = decodeEnvelopePart(encodedToken);
  if (iv.length !== 12 || tag.length !== 16) throw new GitHubCredentialDecryptError();

  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(token), decipher.final()]).toString("utf8");
  } catch {
    throw new GitHubCredentialDecryptError();
  }
}

export interface UpsertGitHubCredentialInput {
  userId: number;
  providerSubject: string;
  accessToken: string;
  grantedScopes?: string;
  expiresAt?: Date | null;
  encryptionKey: string | Buffer;
  now?: Date;
}

export async function upsertGitHubCredential(
  db: Pick<Db, "insert">,
  { userId, providerSubject, accessToken, grantedScopes = "", expiresAt = null, encryptionKey, now = new Date() }: UpsertGitHubCredentialInput,
): Promise<GitHubCredential> {
  const values = {
    providerSubject,
    encryptedAccessToken: encryptGitHubAccessToken(accessToken, encryptionKey),
    grantedScopes,
    expiresAt,
    revokedAt: null,
    updatedAt: now,
  };
  const [credential] = await db.insert(githubCredentials)
    .values({ userId, createdAt: now, ...values })
    .onConflictDoUpdate({ target: githubCredentials.userId, set: values })
    .returning();
  if (!credential) throw new Error("GitHub 凭据写入失败");
  return credential;
}

export async function revokeUserGitHubCredential(
  db: Pick<Db, "update">,
  userId: number,
  now = new Date(),
): Promise<number> {
  const rows = await db.update(githubCredentials)
    .set({ revokedAt: now, updatedAt: now })
    .where(and(eq(githubCredentials.userId, userId), isNull(githubCredentials.revokedAt)))
    .returning({ id: githubCredentials.id });
  return rows.length;
}

export async function resolveActiveGitHubCredential(
  db: Pick<Db, "select">,
  { userId, encryptionKey, now = new Date() }: { userId: number; encryptionKey: string | Buffer; now?: Date },
) {
  const [credential] = await db.select({
    encryptedAccessToken: githubCredentials.encryptedAccessToken,
    providerSubject: githubCredentials.providerSubject,
    grantedScopes: githubCredentials.grantedScopes,
    expiresAt: githubCredentials.expiresAt,
  }).from(githubCredentials)
    .innerJoin(users, eq(users.id, githubCredentials.userId))
    .where(and(
      eq(githubCredentials.userId, userId),
      eq(users.accountStatus, "active"),
      isNull(githubCredentials.revokedAt),
      or(isNull(githubCredentials.expiresAt), gt(githubCredentials.expiresAt, now)),
    ))
    .limit(1);

  if (!credential) return null;
  const { encryptedAccessToken, ...metadata } = credential;
  return { accessToken: decryptGitHubAccessToken(encryptedAccessToken, encryptionKey), ...metadata };
}
