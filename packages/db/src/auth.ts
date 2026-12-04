import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { recordAuditEvent } from "./audit";
import type { Db } from "./index";
import { revokeUserGitHubCredential } from "./github-credentials";
import { cancelUserPendingJobs } from "./jobs";
import { authIdentities, invitations, oauthStates, personalAccessTokens, sessions, users } from "./schema";
import type { Invitation, PersonalAccessToken, User } from "./schema";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_INVITE_TTL_MS = 7 * DAY_MS;
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 30 * DAY_MS;
export const DEFAULT_SESSION_IDLE_TTL_MS = 7 * DAY_MS;
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const PAT_TOKEN_PREFIX = "dsk_";
export const DEFAULT_PAT_TTL_MS = 90 * DAY_MS;
export const MAX_PAT_TTL_MS = 365 * DAY_MS;
export const MIN_PAT_TTL_MS = 60 * 1000;

export type AuthStoreErrorCode =
  | "INVITE_REQUIRED"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  | "INVITE_CONSUMED"
  | "INVITE_BOUND_MISMATCH"
  | "INVITE_NOT_FOUND"
  | "INVITE_INVALID_TTL"
  | "ACCOUNT_INACTIVE"
  | "OAUTH_STATE_STORAGE_FAILED"
  | "INVALID_PROVIDER_SUBJECT"
  | "PAT_INVALID_LABEL"
  | "PAT_INVALID_TTL"
  | "PAT_NOT_FOUND"
  | "PAT_INACTIVE"
  | "SESSION_INVALID"
  | "USER_NOT_FOUND"
  | "CANNOT_DISABLE_SELF";

export class AuthStoreError extends Error {
  constructor(public readonly code: AuthStoreErrorCode) {
    super(code);
    this.name = "AuthStoreError";
  }
}

export function generateOpaqueToken(bytes = 32): string {
  if (!Number.isSafeInteger(bytes) || bytes < 32) {
    throw new RangeError("Opaque tokens require at least 32 whole bytes");
  }
  return randomBytes(bytes).toString("base64url");
}

export function generatePersonalAccessToken() {
  const token = `${PAT_TOKEN_PREFIX}${generateOpaqueToken(32)}`;
  return { token, tokenPrefix: token.slice(0, 12) };
}

export function extractPersonalAccessTokenPrefix(rawToken: string): string | null {
  return /^dsk_[a-z0-9_-]{32,128}$/i.test(rawToken) ? rawToken.slice(0, 12) : null;
}

export function hashSecretToken(rawToken: string, pepper: string): string {
  if (!rawToken || !pepper) throw new Error("Token and pepper must be non-empty");
  return createHmac("sha256", pepper).update(rawToken).digest("hex");
}

export function verifySecretTokenHash(rawToken: string, expectedHash: string, pepper: string): boolean {
  if (!rawToken || !pepper || expectedHash.length !== 64 || !/^[0-9a-f]+$/i.test(expectedHash)) return false;
  const actualHash = hashSecretToken(rawToken, pepper);
  return timingSafeEqual(Buffer.from(actualHash, "hex"), Buffer.from(expectedHash, "hex"));
}

export function computePkceChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

interface InvitationAudit {
  actorUserId: number;
  actorKind?: "admin" | "system";
}

export async function createInvitation(db: Db, {
  pepper,
  createdByUserId,
  ttlMs = DEFAULT_INVITE_TTL_MS,
  now = new Date(),
  audit,
}: {
  pepper: string;
  createdByUserId?: number;
  ttlMs?: number;
  now?: Date;
  audit?: InvitationAudit;
}) {
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_PAT_TTL_MS || ttlMs > 30 * DAY_MS) {
    throw new AuthStoreError("INVITE_INVALID_TTL");
  }
  const token = generateOpaqueToken();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const tokenHash = hashSecretToken(token, pepper);
  const insert = async (conn: Pick<Db, "insert">) => {
    const [invitation] = await conn.insert(invitations).values({
      tokenHash,
      createdByUserId,
      expiresAt,
      createdAt: now,
    }).returning();
    if (audit) {
      await recordAuditEvent(conn, {
        actorUserId: audit.actorUserId,
        actorKind: audit.actorKind ?? "admin",
        action: "invite.create",
        outcome: "success",
        targetType: "invitation",
        targetId: String(invitation.id),
        metadata: { invitationId: invitation.id, expiresAt: expiresAt.toISOString() },
        now,
      });
    }
    return { invitation, token };
  };
  return audit ? db.transaction(insert) : insert(db);
}

/** Preserves the first revocation time. Returns null only when the invitation does not exist. */
export async function revokeInvitation(db: Db, {
  invitationId,
  now = new Date(),
  audit,
}: {
  invitationId: number;
  now?: Date;
  audit?: InvitationAudit;
}) {
  const revoke = async (conn: Pick<Db, "update" | "insert">) => {
    const [invitation] = await conn.update(invitations)
      .set({ revokedAt: sql`coalesce(${invitations.revokedAt}, ${sql.param(now, invitations.revokedAt)})` })
      .where(eq(invitations.id, invitationId))
      .returning();
    if (invitation && audit) {
      await recordAuditEvent(conn, {
        actorUserId: audit.actorUserId,
        actorKind: audit.actorKind ?? "admin",
        action: "invite.revoke",
        outcome: "success",
        targetType: "invitation",
        targetId: String(invitation.id),
        metadata: { invitationId: invitation.id },
        now,
      });
    }
    return invitation ?? null;
  };
  return audit ? db.transaction(revoke) : revoke(db);
}

export function listInvitations(db: Db, { limit = 50, offset = 0 }: {
  limit?: number;
  offset?: number;
} = {}) {
  return db.select({
    id: invitations.id,
    createdByUserId: invitations.createdByUserId,
    boundGithubUserId: invitations.boundGithubUserId,
    consumedByUserId: invitations.consumedByUserId,
    expiresAt: invitations.expiresAt,
    consumedAt: invitations.consumedAt,
    revokedAt: invitations.revokedAt,
    createdAt: invitations.createdAt,
  }).from(invitations).orderBy(desc(invitations.createdAt), desc(invitations.id)).limit(limit).offset(offset);
}

export async function createOAuthState(db: Db, {
  pepper,
  inviteToken,
  ttlMs = DEFAULT_OAUTH_STATE_TTL_MS,
  now = new Date(),
}: {
  pepper: string;
  inviteToken?: string;
  ttlMs?: number;
  now?: Date;
}) {
  if (inviteToken !== undefined && !inviteToken.trim()) throw new AuthStoreError("INVITE_INVALID");
  const state = generateOpaqueToken();
  const browserBindingToken = generateOpaqueToken();
  const pkceCodeVerifier = generateOpaqueToken();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const row = {
    stateHash: hashSecretToken(state, pepper),
    browserBindingHash: hashSecretToken(browserBindingToken, pepper),
    pkceCodeVerifier,
    inviteTokenHash: inviteToken === undefined ? null : hashSecretToken(inviteToken, pepper),
    expiresAt,
    createdAt: now,
  };
  try {
    await db.insert(oauthStates).values(row);
  } catch {
    // Drizzle query errors contain bound parameters, including the verifier.
    throw new AuthStoreError("OAUTH_STATE_STORAGE_FAILED");
  }
  return {
    state,
    browserBindingToken,
    pkceCodeChallenge: computePkceChallengeS256(pkceCodeVerifier),
    expiresAt,
  };
}

/** Returns null for missing, expired, replayed or wrongly bound states. */
export async function consumeOAuthState(db: Db, {
  pepper,
  state,
  browserBindingToken,
  now = new Date(),
}: {
  pepper: string;
  state: string;
  browserBindingToken: string;
  now?: Date;
}) {
  if (!state || !browserBindingToken) return null;
  // Read the old verifier through the source alias in the same statement that clears it.
  const pending = alias(oauthStates, "pending_oauth_state");
  const [consumed] = await db.update(oauthStates)
    .set({ consumedAt: now, pkceCodeVerifier: "" })
    .from(pending)
    .where(and(
      eq(oauthStates.id, pending.id),
      eq(oauthStates.stateHash, hashSecretToken(state, pepper)),
      eq(oauthStates.browserBindingHash, hashSecretToken(browserBindingToken, pepper)),
      isNull(oauthStates.consumedAt),
      gt(oauthStates.expiresAt, now),
    ))
    .returning({
      pkceCodeVerifier: pending.pkceCodeVerifier,
      inviteTokenHash: oauthStates.inviteTokenHash,
    });
  return consumed ?? null;
}

interface CompleteGitHubOAuthLoginInput {
  pepper: string;
  providerSubject: string;
  providerLogin?: string;
  displayName?: string;
  email?: string | null;
  grantedScopes: string;
  inviteToken?: string;
  inviteTokenHash?: string | null;
  previousSessionToken?: string;
  sessionTtlMs?: number;
  idleTtlMs?: number;
  now?: Date;
}

export async function completeGitHubOAuthLogin(db: Db, input: CompleteGitHubOAuthLoginInput) {
  const providerSubject = input.providerSubject.trim();
  if (!providerSubject) throw new AuthStoreError("INVALID_PROVIDER_SUBJECT");
  const { pepper, inviteToken, inviteTokenHash } = input;
  if ((inviteToken !== undefined && inviteTokenHash !== undefined) ||
      (inviteTokenHash != null && (inviteTokenHash.length !== 64 || !/^[0-9a-f]+$/i.test(inviteTokenHash)))) {
    throw new AuthStoreError("INVITE_INVALID");
  }

  // After waiting on the advisory lock, the next statement must see the winner's commit.
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('devscope_auth_github'), hashtext(${providerSubject}))`);
    const [existing] = await tx.select({ identityId: authIdentities.id, user: users })
      .from(authIdentities)
      .innerJoin(users, eq(authIdentities.userId, users.id))
      .where(and(eq(authIdentities.provider, "github"), eq(authIdentities.providerSubject, providerSubject)))
      .for("no key update", { of: users });

    let invitation: Invitation | undefined;
    if (!existing) {
      const tokenHash = inviteTokenHash?.toLowerCase() ?? (inviteToken ? hashSecretToken(inviteToken, pepper) : null);
      if (!tokenHash) throw new AuthStoreError("INVITE_REQUIRED");
      [invitation] = await tx.select().from(invitations)
        .where(eq(invitations.tokenHash, tokenHash))
        .for("update");
    }
    // Start the validity window after obtaining any contended locks.
    const now = input.now ?? new Date();
    const identityMetadata = {
      providerLogin: input.providerLogin ?? null,
      grantedScopes: input.grantedScopes,
      updatedAt: now,
    };

    let user: User;
    if (existing) {
      user = existing.user;
      if (user.accountStatus !== "active") throw new AuthStoreError("ACCOUNT_INACTIVE");
      await tx.update(authIdentities).set(identityMetadata)
        .where(eq(authIdentities.id, existing.identityId));
    } else {
      if (!invitation) throw new AuthStoreError("INVITE_INVALID");
      if (invitation.revokedAt) throw new AuthStoreError("INVITE_REVOKED");
      if (invitation.expiresAt <= now) throw new AuthStoreError("INVITE_EXPIRED");
      if (invitation.consumedAt) throw new AuthStoreError("INVITE_CONSUMED");
      if (invitation.boundGithubUserId !== null && invitation.boundGithubUserId !== providerSubject) {
        throw new AuthStoreError("INVITE_BOUND_MISMATCH");
      }

      [user] = await tx.insert(users).values({
        email: input.email ?? null,
        name: input.displayName ?? null,
        role: "member",
        accountStatus: "active",
        createdAt: now,
        updatedAt: now,
      }).returning();
      await tx.insert(authIdentities).values({
        ...identityMetadata,
        userId: user.id,
        provider: "github",
        providerSubject,
        createdAt: now,
      });
      const consumed = await tx.update(invitations).set({
        boundGithubUserId: providerSubject,
        consumedByUserId: user.id,
        consumedAt: now,
      }).where(and(
        eq(invitations.id, invitation.id),
        isNull(invitations.consumedAt),
        isNull(invitations.revokedAt),
        gt(invitations.expiresAt, now),
      )).returning({ id: invitations.id });
      if (consumed.length !== 1) throw new AuthStoreError("INVITE_INVALID");
    }

    if (input.previousSessionToken) {
      await revokeSessionByHash(tx, hashSecretToken(input.previousSessionToken, pepper), now);
    }
    const issued = await issueSession(tx, {
      pepper, userId: user.id, now, sessionTtlMs: input.sessionTtlMs, idleTtlMs: input.idleTtlMs,
    });
    return { user, ...issued, isNewUser: !existing };
  }, { isolationLevel: "read committed" });
}

async function issueSession(db: Pick<Db, "insert">, {
  pepper,
  userId,
  now,
  sessionTtlMs,
  idleTtlMs,
}: {
  pepper: string;
  userId: number;
  now: Date;
  sessionTtlMs?: number;
  idleTtlMs?: number;
}) {
  const sessionToken = generateOpaqueToken();
  const csrfToken = generateOpaqueToken();
  const expiresAt = new Date(now.getTime() + (sessionTtlMs ?? DEFAULT_SESSION_ABSOLUTE_TTL_MS));
  const idleExpiresAt = new Date(Math.min(
    expiresAt.getTime(),
    now.getTime() + (idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS),
  ));
  const [session] = await db.insert(sessions).values({
    userId,
    sessionTokenHash: hashSecretToken(sessionToken, pepper),
    csrfTokenHash: hashSecretToken(csrfToken, pepper),
    createdAt: now,
    expiresAt,
    idleExpiresAt,
    lastUsedAt: now,
  }).returning();
  return { session, sessionToken, csrfToken };
}

export async function resolveActiveSession(db: Db, {
  pepper,
  sessionToken,
  now = new Date(),
  idleTtlMs = DEFAULT_SESSION_IDLE_TTL_MS,
  touch = true,
}: {
  pepper: string;
  sessionToken: string;
  now?: Date;
  idleTtlMs?: number;
  touch?: boolean;
}) {
  if (!sessionToken) return null;
  const userJoin = eq(sessions.userId, users.id);
  const active = and(
    eq(sessions.sessionTokenHash, hashSecretToken(sessionToken, pepper)),
    isNull(sessions.revokedAt),
    gt(sessions.expiresAt, now),
    gt(sessions.idleExpiresAt, now),
    eq(users.accountStatus, "active"),
  );

  if (!touch) {
    const [activeSession] = await db.select({ session: sessions, user: users })
      .from(sessions).innerJoin(users, userJoin).where(active);
    return activeSession ?? null;
  }

  const idleDeadline = new Date(now.getTime() + idleTtlMs);
  // Recheck revocation and expiry atomically with the touch, not on a stale read.
  const [activeSession] = await db.update(sessions).set({
    lastUsedAt: now,
    idleExpiresAt: sql`least(${sessions.expiresAt}, ${sql.param(idleDeadline, sessions.idleExpiresAt)})`,
  }).from(users)
    .where(and(userJoin, active))
    .returning({ session: sessions, user: users });
  return activeSession ?? null;
}

async function revokeSessionByHash(db: Pick<Db, "update">, tokenHash: string, now: Date, activeForUserId?: number) {
  const revoked = await db.update(sessions).set({ revokedAt: now }).where(and(
    eq(sessions.sessionTokenHash, tokenHash),
    isNull(sessions.revokedAt),
    activeForUserId === undefined ? undefined : and(
      eq(sessions.userId, activeForUserId),
      gt(sessions.expiresAt, now),
      gt(sessions.idleExpiresAt, now),
    ),
  )).returning({ id: sessions.id });
  return revoked.length === 1;
}

/** Returns true only when an unrevoked session was changed. */
export async function revokeSessionByToken(db: Db, {
  pepper,
  sessionToken,
  now = new Date(),
}: {
  pepper: string;
  sessionToken: string;
  now?: Date;
}) {
  if (!sessionToken) return false;
  return revokeSessionByHash(db, hashSecretToken(sessionToken, pepper), now);
}

/** Returns the number of newly revoked sessions. */
export async function revokeAllUserSessions(db: Db, {
  userId,
  now = new Date(),
}: {
  userId: number;
  now?: Date;
}) {
  return revokeUserSessions(db, userId, now);
}

async function revokeUserSessions(db: Pick<Db, "update">, userId: number, now: Date) {
  const revoked = await db.update(sessions).set({ revokedAt: now }).where(and(
    eq(sessions.userId, userId),
    isNull(sessions.revokedAt),
  )).returning({ id: sessions.id });
  return revoked.length;
}

const patPublicColumns = {
  id: personalAccessTokens.id,
  tokenPrefix: personalAccessTokens.tokenPrefix,
  label: personalAccessTokens.label,
  scope: personalAccessTokens.scope,
  createdAt: personalAccessTokens.createdAt,
  expiresAt: personalAccessTokens.expiresAt,
  revokedAt: personalAccessTokens.revokedAt,
  lastUsedAt: personalAccessTokens.lastUsedAt,
  rotatedFromId: personalAccessTokens.rotatedFromId,
};

function sanitizePatRow({ tokenHash: _tokenHash, ...pat }: PersonalAccessToken) {
  return pat;
}

function validatePatLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length < 1 || trimmed.length > 80) throw new AuthStoreError("PAT_INVALID_LABEL");
  return trimmed;
}

function validatePatTtl(ttlMs: number) {
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_PAT_TTL_MS || ttlMs > MAX_PAT_TTL_MS) {
    throw new AuthStoreError("PAT_INVALID_TTL");
  }
}

async function lockUserAccount(db: Pick<Db, "select">, userId: number) {
  const [user] = await db.select({ role: users.role, accountStatus: users.accountStatus })
    .from(users).where(eq(users.id, userId)).for("no key update");
  return user;
}

type PatScope = PersonalAccessToken["scope"];

async function issuePat(db: Pick<Db, "insert">, {
  pepper,
  ttlMs,
  now,
  ...fields
}: {
  pepper: string;
  userId: number;
  label: string;
  scope: PatScope;
  ttlMs: number;
  now: Date;
  rotatedFromId?: number;
}) {
  const { token, tokenPrefix } = generatePersonalAccessToken();
  const [pat] = await db.insert(personalAccessTokens).values({
    ...fields,
    tokenPrefix,
    tokenHash: hashSecretToken(token, pepper),
    createdAt: now,
    expiresAt: new Date(now.getTime() + ttlMs),
  }).returning();
  return { pat: sanitizePatRow(pat), token };
}

export async function createPersonalAccessToken(db: Db, {
  pepper,
  userId,
  label,
  scope = "read",
  ttlMs = DEFAULT_PAT_TTL_MS,
  now = new Date(),
}: {
  pepper: string;
  userId: number;
  label: string;
  scope?: PatScope;
  ttlMs?: number;
  now?: Date;
}) {
  const trimmedLabel = validatePatLabel(label);
  validatePatTtl(ttlMs);

  return db.transaction(async (tx) => {
    const user = await lockUserAccount(tx, userId);
    if (user?.accountStatus !== "active") throw new AuthStoreError("ACCOUNT_INACTIVE");

    const issued = await issuePat(tx, { pepper, userId, label: trimmedLabel, scope, ttlMs, now });
    const { pat } = issued;
    await recordAuditEvent(tx, {
      actorUserId: userId,
      actorKind: user.role === "admin" ? "admin" : "user",
      action: "pat.create",
      outcome: "success",
      targetType: "pat",
      targetId: String(pat.id),
      metadata: { tokenPrefix: pat.tokenPrefix, scope, expiresAt: pat.expiresAt.toISOString() },
      now,
    });
    return issued;
  });
}

export function listPersonalAccessTokens(db: Db, { userId }: { userId: number }) {
  return db.select(patPublicColumns).from(personalAccessTokens)
    .where(eq(personalAccessTokens.userId, userId))
    .orderBy(desc(personalAccessTokens.createdAt), desc(personalAccessTokens.id));
}

export async function revokePersonalAccessToken(db: Db, {
  userId,
  tokenId,
  now = new Date(),
}: {
  userId: number;
  tokenId: number;
  now?: Date;
}) {
  return db.transaction(async (tx) => {
    // Match the lock order used by rotation and account disabling.
    const user = await lockUserAccount(tx, userId);
    if (!user) throw new AuthStoreError("PAT_NOT_FOUND");
    const ownedPat = and(eq(personalAccessTokens.id, tokenId), eq(personalAccessTokens.userId, userId));
    const [existing] = await tx.select().from(personalAccessTokens).where(ownedPat).for("update");
    if (!existing) throw new AuthStoreError("PAT_NOT_FOUND");

    const alreadyRevoked = existing.revokedAt !== null;
    if (!alreadyRevoked) {
      await tx.update(personalAccessTokens).set({ revokedAt: now }).where(ownedPat);
    }
    await recordAuditEvent(tx, {
      actorUserId: userId,
      actorKind: user.role === "admin" ? "admin" : "user",
      action: "pat.revoke",
      outcome: "success",
      targetType: "pat",
      targetId: String(tokenId),
      metadata: { tokenPrefix: existing.tokenPrefix, alreadyRevoked },
      now,
    });
    return { pat: sanitizePatRow({ ...existing, revokedAt: existing.revokedAt ?? now }), revoked: !alreadyRevoked };
  });
}

export async function rotatePersonalAccessToken(db: Db, {
  pepper,
  userId,
  tokenId,
  label,
  scope,
  ttlMs = DEFAULT_PAT_TTL_MS,
  currentSessionToken,
  sessionTtlMs,
  idleTtlMs,
  now: requestedNow,
}: {
  pepper: string;
  userId: number;
  tokenId: number;
  label?: string;
  scope?: PatScope;
  ttlMs?: number;
  currentSessionToken?: string;
  sessionTtlMs?: number;
  idleTtlMs?: number;
  now?: Date;
}) {
  const trimmedLabel = label === undefined ? undefined : validatePatLabel(label);
  validatePatTtl(ttlMs);

  return db.transaction(async (tx) => {
    const user = await lockUserAccount(tx, userId);
    if (user?.accountStatus !== "active") throw new AuthStoreError("ACCOUNT_INACTIVE");

    const ownedPat = and(eq(personalAccessTokens.id, tokenId), eq(personalAccessTokens.userId, userId));
    const [oldPat] = await tx.select(patPublicColumns).from(personalAccessTokens).where(ownedPat).for("update");
    if (!oldPat) throw new AuthStoreError("PAT_NOT_FOUND");
    const now = requestedNow ?? new Date();
    if (oldPat.revokedAt !== null || oldPat.expiresAt <= now) throw new AuthStoreError("PAT_INACTIVE");

    await tx.update(personalAccessTokens).set({ revokedAt: now }).where(ownedPat);
    const issued = await issuePat(tx, {
      pepper, userId, ttlMs, now, rotatedFromId: oldPat.id,
      label: trimmedLabel ?? oldPat.label,
      scope: scope ?? oldPat.scope,
    });
    const { pat } = issued;

    let rotatedSession: Awaited<ReturnType<typeof issueSession>> | null = null;
    if (currentSessionToken !== undefined) {
      if (!currentSessionToken ||
          !(await revokeSessionByHash(tx, hashSecretToken(currentSessionToken, pepper), now, userId))) {
        throw new AuthStoreError("SESSION_INVALID");
      }
      rotatedSession = await issueSession(tx, { pepper, userId, now, sessionTtlMs, idleTtlMs });
    }
    await recordAuditEvent(tx, {
      actorUserId: userId,
      actorKind: user.role === "admin" ? "admin" : "user",
      action: "pat.rotate",
      outcome: "success",
      targetType: "pat",
      targetId: String(pat.id),
      metadata: {
        previousPatId: oldPat.id,
        tokenPrefix: pat.tokenPrefix,
        scope: pat.scope,
        sessionRotated: Boolean(rotatedSession),
      },
      now,
    });
    return { ...issued, rotatedSession };
  });
}

export async function resolveActivePersonalAccessToken(db: Db, {
  pepper,
  token,
  now = new Date(),
  touch = false,
}: {
  pepper: string;
  token: string;
  now?: Date;
  touch?: boolean;
}) {
  if (!token.startsWith(PAT_TOKEN_PREFIX) || extractPersonalAccessTokenPrefix(token) === null) return null;

  const userJoin = eq(personalAccessTokens.userId, users.id);
  const active = and(
    eq(personalAccessTokens.tokenHash, hashSecretToken(token, pepper)),
    isNull(personalAccessTokens.revokedAt),
    gt(personalAccessTokens.expiresAt, now),
    eq(users.accountStatus, "active"),
  );
  const fields = { pat: { ...patPublicColumns, userId: personalAccessTokens.userId }, user: users };
  if (!touch) {
    const [result] = await db.select(fields).from(personalAccessTokens).innerJoin(users, userJoin).where(active);
    return result ?? null;
  }

  const [result] = await db.update(personalAccessTokens).set({ lastUsedAt: now })
    .from(users).where(and(userJoin, active)).returning(fields);
  return result ?? null;
}

const adminUserColumns = {
  id: users.id,
  name: users.name,
  role: users.role,
  accountStatus: users.accountStatus,
};

/** Restricted to trusted operator tooling. */
export async function bootstrapAdminUser(db: Db, {
  userId,
  actorLabel = "ops-cli",
  now = new Date(),
}: {
  userId: number;
  actorLabel?: string;
  now?: Date;
}) {
  return db.transaction(async (tx) => {
    const existing = await lockUserAccount(tx, userId);
    if (!existing) throw new AuthStoreError("USER_NOT_FOUND");
    if (existing.accountStatus !== "active") throw new AuthStoreError("ACCOUNT_INACTIVE");

    const [user] = await tx.update(users).set({ role: "admin", updatedAt: now })
      .where(eq(users.id, userId)).returning({ ...adminUserColumns, updatedAt: users.updatedAt });
    const revokedSessions = existing.role === "admin" ? 0 : await revokeUserSessions(tx, userId, now);
    await recordAuditEvent(tx, {
      actorKind: "system",
      action: "admin.bootstrap",
      outcome: "success",
      targetType: "user",
      targetId: String(userId),
      metadata: { actorLabel, previousRole: existing.role, revokedSessions },
      now,
    });
    return user;
  });
}

export function listUsersForAdmin(db: Db, { limit = 50, offset = 0 }: {
  limit?: number;
  offset?: number;
} = {}) {
  return db.select({
    ...adminUserColumns,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
    providerLogin: authIdentities.providerLogin,
    providerSubject: authIdentities.providerSubject,
  }).from(users)
    .leftJoin(authIdentities, and(eq(authIdentities.userId, users.id), eq(authIdentities.provider, "github")))
    .orderBy(desc(users.createdAt), desc(users.id)).limit(limit).offset(offset);
}

export async function disableUserAccount(db: Db, {
  adminUserId,
  targetUserId,
  now = new Date(),
}: {
  adminUserId: number;
  targetUserId: number;
  now?: Date;
}) {
  if (targetUserId === adminUserId) throw new AuthStoreError("CANNOT_DISABLE_SELF");

  return db.transaction(async (tx) => {
    const target = eq(users.id, targetUserId);
    const [existing] = await tx.select({ accountStatus: users.accountStatus }).from(users).where(target).for("update");
    if (!existing) throw new AuthStoreError("USER_NOT_FOUND");

    const [user] = await tx.update(users).set({ accountStatus: "disabled", updatedAt: now })
      .where(target).returning(adminUserColumns);
    const revokedSessions = await revokeUserSessions(tx, targetUserId, now);
    const pats = await tx.update(personalAccessTokens).set({ revokedAt: now }).where(and(
      eq(personalAccessTokens.userId, targetUserId),
      isNull(personalAccessTokens.revokedAt),
    )).returning({ id: personalAccessTokens.id });
    const revokedPats = pats.length;
    const revokedGitHubCredentials = await revokeUserGitHubCredential(tx, targetUserId, now);
    const cancelledJobs = await cancelUserPendingJobs(tx, targetUserId, "用户账号已停用", now);
    await recordAuditEvent(tx, {
      actorUserId: adminUserId,
      actorKind: "admin",
      action: "admin.user.disable",
      outcome: "success",
      targetType: "user",
      targetId: String(targetUserId),
      metadata: { previousStatus: existing.accountStatus, revokedSessions, revokedPats, revokedGitHubCredentials, cancelledJobs },
      now,
    });
    return { user, revokedSessions, revokedPats, revokedGitHubCredentials, cancelledJobs };
  });
}
