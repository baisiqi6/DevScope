import { count, eq, inArray, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  completeGitHubOAuthLogin,
  computePkceChallengeS256,
  consumeOAuthState,
  createInvitation,
  createOAuthState,
  hashSecretToken,
  resolveActiveSession,
  revokeAllUserSessions,
  revokeInvitation,
  revokeSessionByToken,
} from "./auth";
import * as schema from "./schema";

const connectionString = process.env.TEST_DATABASE_URL;
const describeIntegration = connectionString ? describe : describe.skip;

const pepper = "synthetic-auth-integration-pepper";
const now = new Date("2026-12-01T00:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const fixturePrefix = "auth-integration:";

describeIntegration("persistent auth on PostgreSQL", () => {
  // 单连接池分别持有不同 PostgreSQL 后端，避免并发用例被同一连接串行化。
  const pool = new pg.Pool({ connectionString, max: 1 });
  const otherPool = new pg.Pool({ connectionString, max: 1 });
  const db = drizzle(pool, { schema });
  const otherDb = drizzle(otherPool, { schema });
  const invitationIds: number[] = [];
  const stateHashes: string[] = [];

  beforeAll(async () => {
    const [a, b] = await Promise.all([
      pool.query<{ pid: number }>("select pg_backend_pid() as pid"),
      otherPool.query<{ pid: number }>("select pg_backend_pid() as pid"),
    ]);
    expect(a.rows[0].pid).not.toBe(b.rows[0].pid);
  });

  afterEach(async () => {
    if (stateHashes.length) {
      await db.delete(schema.oauthStates)
        .where(inArray(schema.oauthStates.stateHash, stateHashes.splice(0)));
    }
    if (invitationIds.length) {
      await db.delete(schema.invitations)
        .where(inArray(schema.invitations.id, invitationIds.splice(0)));
    }
    await db.delete(schema.users).where(like(schema.users.name, `${fixturePrefix}%`));
  });

  afterAll(async () => {
    await Promise.all([pool.end(), otherPool.end()]);
  });

  async function invite(ttlMs?: number) {
    const result = await createInvitation(db, { pepper, ttlMs, now });
    invitationIds.push(result.invitation.id);
    return result;
  }

  async function startOAuth(inviteToken?: string, ttlMs?: number) {
    const result = await createOAuthState(db, { pepper, inviteToken, ttlMs, now });
    stateHashes.push(hashSecretToken(result.state, pepper));
    return result;
  }

  function loginInput(
    providerSubject: string,
    inviteToken?: string,
    overrides: Partial<Parameters<typeof completeGitHubOAuthLogin>[1]> = {},
  ) {
    return {
      pepper,
      now,
      providerSubject,
      displayName: fixturePrefix + providerSubject,
      grantedScopes: "",
      inviteToken,
      ...overrides,
    };
  }

  async function authCounts() {
    const [user] = await db.select({ n: count() }).from(schema.users);
    const [identity] = await db.select({ n: count() }).from(schema.authIdentities);
    const [session] = await db.select({ n: count() }).from(schema.sessions);
    return [user.n, identity.n, session.n];
  }

  async function storedInvitation(id: number) {
    const [row] = await db.select().from(schema.invitations).where(eq(schema.invitations.id, id));
    return row;
  }

  it("passes only the stored invitation hash from OAuth state to atomic login", async () => {
    const { invitation, token } = await invite();
    const baseline = await authCounts();
    for (const invalidToken of ["", " \t"]) {
      await expect(createOAuthState(db, { pepper, inviteToken: invalidToken, now }))
        .rejects.toMatchObject({ code: "INVITE_INVALID" });
    }
    const state = await startOAuth(token);
    expect((await storedInvitation(invitation.id)).consumedAt).toBeNull();

    const consumed = await consumeOAuthState(db, { pepper, ...state, now });
    const inviteTokenHash = hashSecretToken(token, pepper);
    expect(consumed).toMatchObject({ inviteTokenHash });
    await expect(completeGitHubOAuthLogin(db, loginInput("1002", token, { inviteTokenHash })))
      .rejects.toMatchObject({ code: "INVITE_INVALID" });
    await expect(completeGitHubOAuthLogin(db, loginInput("1002", undefined, { inviteTokenHash: "g".repeat(64) })))
      .rejects.toMatchObject({ code: "INVITE_INVALID" });
    expect(await authCounts()).toEqual(baseline);
    expect((await storedInvitation(invitation.id)).consumedAt).toBeNull();

    const login = await completeGitHubOAuthLogin(db, loginInput("1002", undefined, {
      inviteTokenHash: consumed?.inviteTokenHash,
    }));
    expect((await storedInvitation(invitation.id))).toMatchObject({
      consumedByUserId: login.user.id,
      consumedAt: now,
      boundGithubUserId: "1002",
    });
  });

  it("stores only an HMAC and rejects missing, invalid, expired, revoked and cross-account invitations", async () => {
    const baseline = await authCounts();
    const expired = await invite(1);
    const revoked = await invite();
    const bound = await invite();
    const persisted = await storedInvitation(expired.invitation.id);
    expect(persisted.tokenHash).toBe(hashSecretToken(expired.token, pepper));
    expect(JSON.stringify(persisted)).not.toContain(expired.token);
    expect(revoked.invitation.expiresAt).toEqual(later(7 * 24 * 60 * 60 * 1000));

    await revokeInvitation(db, { invitationId: revoked.invitation.id, now });
    await revokeInvitation(db, { invitationId: revoked.invitation.id, now: later(1) });
    expect((await storedInvitation(revoked.invitation.id)).revokedAt).toEqual(now);
    await db.update(schema.invitations).set({ boundGithubUserId: "1000" })
      .where(eq(schema.invitations.id, bound.invitation.id));

    for (const [token, at, code] of [
      [undefined, now, "INVITE_REQUIRED"],
      ["unknown-invite-token", now, "INVITE_INVALID"],
      [expired.token, later(1), "INVITE_EXPIRED"],
      [revoked.token, later(1), "INVITE_REVOKED"],
      [bound.token, now, "INVITE_BOUND_MISMATCH"],
    ] as const) {
      await expect(completeGitHubOAuthLogin(db, loginInput("1001", token, { now: at })))
        .rejects.toMatchObject({ code });
    }
    expect(await authCounts()).toEqual(baseline);
    expect(await storedInvitation(bound.invitation.id)).toMatchObject({
      boundGithubUserId: "1000",
      consumedAt: null,
      consumedByUserId: null,
    });
  });

  it("rejects a consumed invitation for another identity without leaving a partial account", async () => {
    const invitation = await invite();
    const first = await completeGitHubOAuthLogin(db, loginInput("2001", invitation.token));
    const baseline = await authCounts();

    await expect(completeGitHubOAuthLogin(db, loginInput("2002", invitation.token)))
      .rejects.toMatchObject({ code: "INVITE_CONSUMED" });
    expect(await authCounts()).toEqual(baseline);
    expect(await storedInvitation(invitation.invitation.id)).toMatchObject({
      boundGithubUserId: "2001",
      consumedAt: now,
      consumedByUserId: first.user.id,
    });
  });

  it("lets exactly one of two different GitHub IDs claim a single invitation", async () => {
    const invitation = await invite();
    const [usersBefore, identitiesBefore, sessionsBefore] = await authCounts();
    const results = await Promise.allSettled([
      completeGitHubOAuthLogin(db, loginInput("3001", invitation.token)),
      completeGitHubOAuthLogin(otherDb, loginInput("3002", invitation.token)),
    ]);

    const winners = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    expect(winners).toHaveLength(1);
    const losers = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ code: "INVITE_CONSUMED" });
    expect(winners[0].isNewUser).toBe(true);
    expect(await authCounts()).toEqual([usersBefore + 1, identitiesBefore + 1, sessionsBefore + 1]);
    expect(await storedInvitation(invitation.invitation.id)).toMatchObject({
      consumedByUserId: winners[0].user.id,
      boundGithubUserId: winners[0].user.name?.slice(fixturePrefix.length),
    });
  });

  it("serializes concurrent onboarding of the same stable GitHub ID", async () => {
    const first = await invite();
    const second = await invite();
    const [usersBefore, identitiesBefore, sessionsBefore] = await authCounts();
    const results = await Promise.all([
      completeGitHubOAuthLogin(db, loginInput(" 4001 ", first.token)),
      completeGitHubOAuthLogin(otherDb, loginInput("4001", second.token)),
    ]);

    expect(results.map(({ isNewUser }) => isNewUser).sort()).toEqual([false, true]);
    expect(results[0].user.id).toBe(results[1].user.id);
    expect(results[0].session.id).not.toBe(results[1].session.id);
    expect(await authCounts()).toEqual([usersBefore + 1, identitiesBefore + 1, sessionsBefore + 2]);
    const rows = await Promise.all([
      storedInvitation(first.invitation.id),
      storedInvitation(second.invitation.id),
    ]);
    expect(rows.filter(({ consumedAt }) => consumedAt !== null)).toHaveLength(1);
    expect(rows.find(({ consumedAt }) => consumedAt !== null)).toMatchObject({
      boundGithubUserId: "4001",
      consumedByUserId: results[0].user.id,
    });
  });

  it("rotates the old session and refreshes identity metadata without spending a new invitation", async () => {
    const entry = await invite();
    const spare = await invite();
    const first = await completeGitHubOAuthLogin(db, loginInput("5001", entry.token, {
      providerLogin: "old-login",
    }));
    const second = await completeGitHubOAuthLogin(db, loginInput("5001", spare.token, {
      providerLogin: "renamed-login",
      grantedScopes: "scope-fixture",
      previousSessionToken: first.sessionToken,
      now: later(1),
    }));

    expect(first.user).toMatchObject({ email: null, role: "member", accountStatus: "active" });
    expect(second.isNewUser).toBe(false);
    expect(second.user.id).toBe(first.user.id);
    expect(second.sessionToken).not.toBe(first.sessionToken);
    expect(second.csrfToken).not.toBe(first.csrfToken);
    expect(second.session.sessionTokenHash).toBe(hashSecretToken(second.sessionToken, pepper));
    expect(second.session.csrfTokenHash).toBe(hashSecretToken(second.csrfToken, pepper));
    expect(await storedInvitation(spare.invitation.id)).toMatchObject({
      consumedAt: null, consumedByUserId: null, boundGithubUserId: null,
    });
    const [identity] = await db.select().from(schema.authIdentities)
      .where(eq(schema.authIdentities.userId, first.user.id));
    expect(identity).toMatchObject({
      provider: "github", providerSubject: "5001", providerLogin: "renamed-login",
      grantedScopes: "scope-fixture", updatedAt: later(1),
    });
    await expect(resolveActiveSession(db, { pepper, sessionToken: first.sessionToken, now: later(1) }))
      .resolves.toBeNull();
    await expect(resolveActiveSession(db, { pepper, sessionToken: second.sessionToken, now: later(1) }))
      .resolves.toMatchObject({ session: { id: second.session.id }, user: { id: first.user.id } });
  });

  it("atomically consumes only browser-bound unexpired OAuth state and clears its PKCE verifier", async () => {
    const invitation = await invite();
    const handshake = await startOAuth(invitation.token);
    expect(handshake.expiresAt).toEqual(later(10 * 60 * 1000));
    const [stored] = await db.select().from(schema.oauthStates)
      .where(eq(schema.oauthStates.stateHash, hashSecretToken(handshake.state, pepper)));
    expect(stored).toMatchObject({
      consumedAt: null,
      browserBindingHash: hashSecretToken(handshake.browserBindingToken, pepper),
      inviteTokenHash: hashSecretToken(invitation.token, pepper),
    });
    expect(JSON.stringify(stored)).not.toContain(handshake.state);
    expect(JSON.stringify(stored)).not.toContain(handshake.browserBindingToken);
    expect(JSON.stringify(stored)).not.toContain(invitation.token);
    expect(await storedInvitation(invitation.invitation.id)).toMatchObject({ consumedAt: null });

    await expect(consumeOAuthState(db, {
      pepper, state: handshake.state, browserBindingToken: "wrong-cookie", now,
    })).resolves.toBeNull();
    const input = {
      pepper, state: handshake.state, browserBindingToken: handshake.browserBindingToken, now,
    };
    const results = await Promise.all([consumeOAuthState(db, input), consumeOAuthState(otherDb, input)]);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    const consumed = results.find((result) => result !== null);
    expect(consumed).toMatchObject({
      pkceCodeVerifier: stored.pkceCodeVerifier,
      inviteTokenHash: stored.inviteTokenHash,
    });
    expect(stored.pkceCodeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(computePkceChallengeS256(stored.pkceCodeVerifier)).toBe(handshake.pkceCodeChallenge);
    await expect(consumeOAuthState(db, input)).resolves.toBeNull();
    const [after] = await db.select().from(schema.oauthStates).where(eq(schema.oauthStates.id, stored.id));
    expect(after).toMatchObject({ pkceCodeVerifier: "", consumedAt: now });
    expect(await storedInvitation(invitation.invitation.id)).toMatchObject({ consumedAt: null });

    const expired = await startOAuth(undefined, 1);
    await expect(consumeOAuthState(db, {
      pepper, state: expired.state, browserBindingToken: expired.browserBindingToken, now: later(1),
    })).resolves.toBeNull();
  });

  it("enforces idle and absolute expiries and caps a touched session at its absolute expiry", async () => {
    const invitation = await invite();
    const entry = await completeGitHubOAuthLogin(db, loginInput("6001", invitation.token, {
      sessionTtlMs: 100, idleTtlMs: 20,
    }));
    const input = { pepper, sessionToken: entry.sessionToken };
    expect(entry.session).toMatchObject({ expiresAt: later(100), idleExpiresAt: later(20) });

    await expect(resolveActiveSession(db, { ...input, now: later(10), touch: false }))
      .resolves.toMatchObject({ session: { lastUsedAt: now, idleExpiresAt: later(20) } });
    await expect(resolveActiveSession(db, { ...input, now: later(20) })).resolves.toBeNull();

    const next = await completeGitHubOAuthLogin(db, loginInput("6001", undefined, {
      sessionTtlMs: 100, idleTtlMs: 20,
    }));
    const nextInput = { pepper, sessionToken: next.sessionToken };
    await expect(resolveActiveSession(db, { ...nextInput, now: later(10), idleTtlMs: 200 }))
      .resolves.toMatchObject({ session: { lastUsedAt: later(10), idleExpiresAt: later(100) } });
    await expect(resolveActiveSession(db, { ...nextInput, now: later(100) })).resolves.toBeNull();
  });

  it("rejects revoked sessions and sessions for inactive users", async () => {
    const invitation = await invite();
    const first = await completeGitHubOAuthLogin(db, loginInput("7001", invitation.token));
    const second = await completeGitHubOAuthLogin(db, loginInput("7001"));
    const third = await completeGitHubOAuthLogin(db, loginInput("7001"));
    const otherInvitation = await invite();
    const other = await completeGitHubOAuthLogin(db, loginInput("7002", otherInvitation.token));
    const firstToken = { pepper, sessionToken: first.sessionToken };
    const secondToken = { pepper, sessionToken: second.sessionToken };
    const thirdToken = { pepper, sessionToken: third.sessionToken };

    expect(first.session.expiresAt).toEqual(later(30 * 24 * 60 * 60 * 1000));
    expect(first.session.idleExpiresAt).toEqual(later(7 * 24 * 60 * 60 * 1000));
    await expect(revokeSessionByToken(db, { ...firstToken, now })).resolves.toBe(true);
    await expect(revokeSessionByToken(db, { ...firstToken, now: later(1) })).resolves.toBe(false);
    await expect(resolveActiveSession(db, { ...firstToken, now: later(1) })).resolves.toBeNull();

    await db.update(schema.users).set({ accountStatus: "deletion_requested" })
      .where(eq(schema.users.id, first.user.id));
    const baseline = await authCounts();
    await expect(resolveActiveSession(db, { ...secondToken, now: later(1) })).resolves.toBeNull();
    await expect(completeGitHubOAuthLogin(db, loginInput("7001"))).rejects
      .toMatchObject({ code: "ACCOUNT_INACTIVE" });
    expect(await authCounts()).toEqual(baseline);

    await expect(revokeAllUserSessions(db, { userId: first.user.id, now: later(2) })).resolves.toBe(2);
    await db.update(schema.users).set({ accountStatus: "active" }).where(eq(schema.users.id, first.user.id));
    await expect(resolveActiveSession(db, { ...secondToken, now: later(2) })).resolves.toBeNull();
    await expect(resolveActiveSession(db, { ...thirdToken, now: later(2) })).resolves.toBeNull();
    await expect(resolveActiveSession(db, { pepper, sessionToken: other.sessionToken, now: later(2) }))
      .resolves.toMatchObject({ user: { id: other.user.id } });
  });

  it("rolls back onboarding on duplicate email and leaves the invitation reusable", async () => {
    const email = "auth-integration-duplicate@test.invalid";
    await db.insert(schema.users).values({ email, name: fixturePrefix + "legacy" });
    const invitation = await invite();
    const baseline = await authCounts();

    await expect(completeGitHubOAuthLogin(db, loginInput("8001", invitation.token, { email })))
      .rejects.toMatchObject({ cause: { code: "23505", constraint: "users_email_unique" } });
    expect(await authCounts()).toEqual(baseline);
    expect(await storedInvitation(invitation.invitation.id)).toMatchObject({
      consumedAt: null, consumedByUserId: null, boundGithubUserId: null,
    });
    const retry = await completeGitHubOAuthLogin(db, loginInput("8001", invitation.token));
    expect(retry.isNewUser).toBe(true);
  });
});
