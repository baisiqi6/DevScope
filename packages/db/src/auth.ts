import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "./index";
import { authIdentities, invitations, oauthStates, sessions, users } from "./schema";
import type { Invitation, User } from "./schema";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_INVITE_TTL_MS = 7 * DAY_MS;
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 30 * DAY_MS;
export const DEFAULT_SESSION_IDLE_TTL_MS = 7 * DAY_MS;
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export type AuthStoreErrorCode =
  | "INVITE_REQUIRED"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  | "INVITE_CONSUMED"
  | "INVITE_BOUND_MISMATCH"
  | "ACCOUNT_INACTIVE"
  | "OAUTH_STATE_STORAGE_FAILED"
  | "INVALID_PROVIDER_SUBJECT";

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

export async function createInvitation(db: Db, {
  pepper,
  createdByUserId,
  ttlMs = DEFAULT_INVITE_TTL_MS,
  now = new Date(),
}: {
  pepper: string;
  createdByUserId?: number;
  ttlMs?: number;
  now?: Date;
}) {
  const token = generateOpaqueToken();
  const [invitation] = await db.insert(invitations).values({
    tokenHash: hashSecretToken(token, pepper),
    createdByUserId,
    expiresAt: new Date(now.getTime() + ttlMs),
    createdAt: now,
  }).returning();
  return { invitation, token };
}

/** Preserves the first revocation time. Returns null only when the invitation does not exist. */
export async function revokeInvitation(db: Db, {
  invitationId,
  now = new Date(),
}: {
  invitationId: number;
  now?: Date;
}) {
  const [invitation] = await db.update(invitations)
    .set({ revokedAt: sql`coalesce(${invitations.revokedAt}, ${sql.param(now, invitations.revokedAt)})` })
    .where(eq(invitations.id, invitationId))
    .returning();
  return invitation ?? null;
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
    const sessionToken = generateOpaqueToken();
    const csrfToken = generateOpaqueToken();
    const expiresAt = new Date(now.getTime() + (input.sessionTtlMs ?? DEFAULT_SESSION_ABSOLUTE_TTL_MS));
    const idleExpiresAt = new Date(Math.min(
      expiresAt.getTime(),
      now.getTime() + (input.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS),
    ));
    const [session] = await tx.insert(sessions).values({
      userId: user.id,
      sessionTokenHash: hashSecretToken(sessionToken, pepper),
      csrfTokenHash: hashSecretToken(csrfToken, pepper),
      createdAt: now,
      expiresAt,
      idleExpiresAt,
      lastUsedAt: now,
    }).returning();
    return { user, session, sessionToken, csrfToken, isNewUser: !existing };
  }, { isolationLevel: "read committed" });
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

async function revokeSessionByHash(db: Pick<Db, "update">, tokenHash: string, now: Date) {
  const [revoked] = await db.update(sessions).set({ revokedAt: now }).where(and(
    eq(sessions.sessionTokenHash, tokenHash),
    isNull(sessions.revokedAt),
  )).returning({ id: sessions.id });
  return revoked !== undefined;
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
  const revoked = await db.update(sessions).set({ revokedAt: now }).where(and(
    eq(sessions.userId, userId),
    isNull(sessions.revokedAt),
  )).returning({ id: sessions.id });
  return revoked.length;
}
