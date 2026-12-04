import { and, count, eq, inArray, like, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MIN_PAT_TTL_MS,
  bootstrapAdminUser,
  completeGitHubOAuthLogin,
  computePkceChallengeS256,
  consumeOAuthState,
  createInvitation,
  createOAuthState,
  createPersonalAccessToken,
  disableUserAccount,
  generateOpaqueToken,
  hashSecretToken,
  listInvitations,
  listPersonalAccessTokens,
  listUsersForAdmin,
  resolveActivePersonalAccessToken,
  resolveActiveSession,
  revokeAllUserSessions,
  revokeInvitation,
  revokePersonalAccessToken,
  revokeSessionByToken,
  rotatePersonalAccessToken,
} from "./auth";
import { resolveActiveGitHubCredential, upsertGitHubCredential } from "./github-credentials";
import { enqueueJob, SYSTEM_SCHEDULER_PRINCIPAL_KEY, type EnqueueJobInput } from "./jobs";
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
  const jobIds: number[] = [];

  beforeAll(async () => {
    const [a, b] = await Promise.all([
      pool.query<{ pid: number }>("select pg_backend_pid() as pid"),
      otherPool.query<{ pid: number }>("select pg_backend_pid() as pid"),
    ]);
    expect(a.rows[0].pid).not.toBe(b.rows[0].pid);
  });

  afterEach(async () => {
    const fixtures = await db.select({ id: schema.users.id }).from(schema.users)
      .where(like(schema.users.name, `${fixturePrefix}%`));
    if (fixtures.length) {
      const ids = fixtures.map(({ id }) => id);
      await db.delete(schema.auditEvents).where(or(
        inArray(schema.auditEvents.actorUserId, ids),
        and(eq(schema.auditEvents.targetType, "user"), inArray(schema.auditEvents.targetId, ids.map(String))),
      ));
    }
    if (stateHashes.length) {
      await db.delete(schema.oauthStates)
        .where(inArray(schema.oauthStates.stateHash, stateHashes.splice(0)));
    }
    if (invitationIds.length) {
      await db.delete(schema.invitations)
        .where(inArray(schema.invitations.id, invitationIds.splice(0)));
    }
    if (jobIds.length) {
      await db.delete(schema.jobs).where(inArray(schema.jobs.id, jobIds.splice(0)));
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

  async function registerUser(providerSubject: string, email?: string) {
    const invitation = await invite();
    return completeGitHubOAuthLogin(db, loginInput(providerSubject, invitation.token, {
      providerLogin: `github-${providerSubject}`,
      email,
    }));
  }

  async function readActorAudit(userId: number) {
    return db.select().from(schema.auditEvents)
      .where(eq(schema.auditEvents.actorUserId, userId))
      .orderBy(schema.auditEvents.id);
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
    const expired = await invite(MIN_PAT_TTL_MS);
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
      [expired.token, later(MIN_PAT_TTL_MS), "INVITE_EXPIRED"],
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

  it("creates, lists, resolves, touches and idempotently revokes owner-scoped PATs", async () => {
    const { user } = await registerUser("pat-lifecycle");
    const { user: otherUser } = await registerUser("pat-other-user");
    const input = { pepper, userId: user.id, label: "  CI access  ", now, ttlMs: MIN_PAT_TTL_MS };
    for (const label of [" ", "a".repeat(81)]) {
      await expect(createPersonalAccessToken(db, { ...input, label }))
        .rejects.toMatchObject({ code: "PAT_INVALID_LABEL" });
    }
    for (const ttlMs of [MIN_PAT_TTL_MS - 1, 365 * 86_400_000 + 1, Infinity, 60_000.5]) {
      await expect(createPersonalAccessToken(db, { ...input, ttlMs }))
        .rejects.toMatchObject({ code: "PAT_INVALID_TTL" });
    }
    const { pat, token } = await createPersonalAccessToken(db, input);
    const opaqueLabel = generateOpaqueToken();
    expect(opaqueLabel).toHaveLength(43);
    const { pat: second } = await createPersonalAccessToken(db, { ...input, label: opaqueLabel, scope: "write" });
    expect(pat).toMatchObject({
      label: "CI access", scope: "read", tokenPrefix: token.slice(0, 12),
      expiresAt: later(MIN_PAT_TTL_MS), lastUsedAt: null,
    });
    expect(pat).not.toHaveProperty("tokenHash");
    const [stored] = await db.select({ hash: schema.personalAccessTokens.tokenHash })
      .from(schema.personalAccessTokens).where(eq(schema.personalAccessTokens.id, pat.id));
    expect(stored.hash).toBe(hashSecretToken(token, pepper));

    const listed = await listPersonalAccessTokens(db, { userId: user.id });
    expect(listed.map(({ id }) => id)).toEqual([second.id, pat.id]);
    expect(listed.every((row) => !("tokenHash" in row))).toBe(true);
    expect(await listPersonalAccessTokens(db, { userId: otherUser.id })).toEqual([]);
    await expect(revokePersonalAccessToken(db, { userId: otherUser.id, tokenId: pat.id, now }))
      .rejects.toMatchObject({ code: "PAT_NOT_FOUND" });

    const resolve = { pepper, token, now: later(10) };
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, touch: false }))
      .toMatchObject({ pat: { id: pat.id, lastUsedAt: null }, user: { id: user.id } });
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, touch: true }))
      .toMatchObject({ pat: { id: pat.id, lastUsedAt: resolve.now } });
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, now: later(11) }))
      .toMatchObject({ pat: { lastUsedAt: resolve.now } });
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, now: later(MIN_PAT_TTL_MS), touch: true }))
      .toBeNull();
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, token: pat.tokenPrefix, touch: true }))
      .toBeNull();

    const revoke = { userId: user.id, tokenId: pat.id, now: later(20) };
    expect(await revokePersonalAccessToken(db, revoke)).toMatchObject({ revoked: true, pat: { revokedAt: revoke.now } });
    expect(await revokePersonalAccessToken(db, { ...revoke, now: later(21) }))
      .toMatchObject({ revoked: false, pat: { revokedAt: revoke.now } });
    expect(await resolveActivePersonalAccessToken(db, { ...resolve, now: later(22) })).toBeNull();
    const events = await readActorAudit(user.id);
    expect(events.map(({ action }) => action)).toEqual(["pat.create", "pat.create", "pat.revoke", "pat.revoke"]);
    expect(events[0]).toMatchObject({
      actorKind: "user", outcome: "success", targetType: "pat", targetId: String(pat.id),
    });
    expect(events[0].metadata).toEqual({ tokenPrefix: pat.tokenPrefix, scope: pat.scope, expiresAt: pat.expiresAt.toISOString() });
    expect(events[3].metadata).toEqual({ tokenPrefix: pat.tokenPrefix, alreadyRevoked: true });
    expect(JSON.stringify(events)).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(stored.hash);
    expect(JSON.stringify(await db.select().from(schema.auditEvents))).not.toContain(opaqueLabel);
  });

  it("rejects PAT creation and both resolution paths for an inactive account", async () => {
    const { user } = await registerUser("pat-inactive");
    const input = { pepper, userId: user.id, now, label: "Job" };
    const { token, pat } = await createPersonalAccessToken(db, input);
    await db.update(schema.users).set({ accountStatus: "disabled" }).where(eq(schema.users.id, user.id));
    await expect(createPersonalAccessToken(db, input)).rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });
    await expect(rotatePersonalAccessToken(db, { ...input, tokenId: pat.id }))
      .rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });
    for (const touch of [false, true]) {
      expect(await resolveActivePersonalAccessToken(db, { pepper, token, now, touch })).toBeNull();
    }
    expect(await listPersonalAccessTokens(db, { userId: user.id })).toMatchObject([{ lastUsedAt: null }]);
  });

  it("serializes competing PAT rotations and replaces the active browser session", async () => {
    const login = await registerUser("pat-rotation");
    const { pat: previous, token: previousToken } = await createPersonalAccessToken(db, {
      pepper, userId: login.user.id, now, label: "Automation", scope: "write",
    });
    const rotatedAt = later(10);
    const rotate = {
      pepper, userId: login.user.id, tokenId: previous.id, now: rotatedAt,
      currentSessionToken: login.sessionToken, sessionTtlMs: 90_000, idleTtlMs: 60_000,
    };
    const results = await Promise.allSettled([
      rotatePersonalAccessToken(db, rotate),
      rotatePersonalAccessToken(otherDb, rotate),
    ]);
    const [winner] = results.filter((result) => result.status === "fulfilled");
    const failures = results.filter((result) => result.status === "rejected");
    expect(failures.map(({ reason }) => reason)).toEqual([expect.objectContaining({ code: "PAT_INACTIVE" })]);
    const { pat, token, rotatedSession } = winner.value;
    expect(pat).toMatchObject({ rotatedFromId: previous.id, label: "Automation", scope: "write" });
    expect(pat).not.toHaveProperty("tokenHash");
    expect(rotatedSession).not.toBeNull();
    const newSession = rotatedSession!;
    expect(newSession.sessionToken).not.toBe(login.sessionToken);
    expect(newSession.csrfToken).not.toBe(login.csrfToken);
    expect(newSession.session).toMatchObject({
      userId: login.user.id, expiresAt: later(90_010), idleExpiresAt: later(60_010),
      csrfTokenHash: hashSecretToken(newSession.csrfToken, pepper),
    });

    const auth = { pepper, now: rotatedAt, touch: false };
    expect(await resolveActivePersonalAccessToken(db, { ...auth, token: previousToken })).toBeNull();
    expect(await resolveActivePersonalAccessToken(db, { ...auth, token, touch: true }))
      .toMatchObject({ pat: { id: pat.id, lastUsedAt: rotatedAt } });
    expect(await resolveActiveSession(db, { ...auth, sessionToken: login.sessionToken })).toBeNull();
    expect(await resolveActiveSession(db, { ...auth, sessionToken: newSession.sessionToken }))
      .toMatchObject({ session: { id: newSession.session.id } });

    const events = await readActorAudit(login.user.id);
    expect(events.map(({ action }) => action)).toEqual(["pat.create", "pat.rotate"]);
    expect(events[1]).toMatchObject({
      outcome: "success", targetId: String(pat.id),
      metadata: {
        previousPatId: previous.id, tokenPrefix: pat.tokenPrefix, scope: "write", sessionRotated: true,
      },
    });
    const auditJson = JSON.stringify(events);
    for (const secret of [previousToken, token, login.sessionToken, login.csrfToken, newSession.sessionToken, newSession.csrfToken]) {
      expect(auditJson).not.toContain(secret);
      expect(auditJson).not.toContain(hashSecretToken(secret, pepper));
    }
  });

  it("rolls back PAT and session revocation when issuing the replacement session fails", async () => {
    const login = await registerUser("pat-rotation-rollback");
    const { pat, token } = await createPersonalAccessToken(db, {
      pepper, userId: login.user.id, now, label: "Automation",
    });
    const rotatedAt = later(10);
    await expect(rotatePersonalAccessToken(db, {
      pepper, userId: login.user.id, tokenId: pat.id, now: rotatedAt,
      currentSessionToken: login.sessionToken, sessionTtlMs: Infinity,
    })).rejects.toThrow();
    expect(await listPersonalAccessTokens(db, { userId: login.user.id }))
      .toMatchObject([{ id: pat.id, revokedAt: null }]);
    const auth = { pepper, now: rotatedAt, touch: false };
    expect(await resolveActivePersonalAccessToken(db, { ...auth, token })).not.toBeNull();
    expect(await resolveActiveSession(db, { ...auth, sessionToken: login.sessionToken })).not.toBeNull();
    expect((await readActorAudit(login.user.id)).map(({ action }) => action)).toEqual(["pat.create"]);
  });

  it("allows only one of two different PAT rotations to consume the same Web session", async () => {
    const login = await registerUser("pat-shared-session");
    const { userId } = login.session;
    const { pat: first } = await createPersonalAccessToken(db, { pepper, userId, now, label: "First PAT" });
    const { pat: second } = await createPersonalAccessToken(db, { pepper, userId, now, label: "Second PAT" });
    const rotate = { pepper, userId, now: later(10), currentSessionToken: login.sessionToken };

    const results = await Promise.allSettled([
      rotatePersonalAccessToken(db, { ...rotate, tokenId: first.id }),
      rotatePersonalAccessToken(otherDb, { ...rotate, tokenId: second.id }),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected").map(({ reason }) => reason))
      .toEqual([expect.objectContaining({ code: "SESSION_INVALID" })]);
    const { pat, rotatedSession } = winners[0].value;
    const losingPat = pat.rotatedFromId === first.id ? second : first;
    const pats = await listPersonalAccessTokens(db, { userId });
    expect(pats).toHaveLength(3);
    expect(pats).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pat.id, revokedAt: null }),
      expect.objectContaining({ id: pat.rotatedFromId, revokedAt: rotate.now }),
      expect.objectContaining({ id: losingPat.id, revokedAt: null }),
    ]));
    const webSessions = await db.select().from(schema.sessions).where(eq(schema.sessions.userId, userId));
    expect(rotatedSession).not.toBeNull();
    expect(webSessions).toHaveLength(2);
    expect(webSessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: login.session.id, revokedAt: rotate.now }),
      expect.objectContaining({ id: rotatedSession!.session.id, revokedAt: null }),
    ]));
    expect((await readActorAudit(userId)).map(({ action }) => action)).toEqual(["pat.create", "pat.create", "pat.rotate"]);
  });

  it("bootstraps an active admin and lists users and invitations using safe fields", async () => {
    const { user: admin, sessionToken } = await registerUser("ops-admin", "private@example.test");
    const { user: member } = await registerUser("ops-member");
    const promotedAt = later(10);
    expect(await bootstrapAdminUser(db, { userId: admin.id, actorLabel: "operator", now: promotedAt }))
      .toMatchObject({ id: admin.id, role: "admin", updatedAt: promotedAt });
    const auth = { pepper, now: promotedAt, touch: false };
    await expect(resolveActiveSession(db, { ...auth, sessionToken })).resolves.toBeNull();
    const [bootstrap] = await db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.action, "admin.bootstrap"), eq(schema.auditEvents.targetId, String(admin.id)),
    ));
    expect(bootstrap).toMatchObject({
      actorUserId: null, actorKind: "system", outcome: "success", targetType: "user",
      metadata: { actorLabel: "operator", previousRole: "member", revokedSessions: 1 },
    });
    const users = await listUsersForAdmin(db, {});
    const usersById = users.filter(({ id }) => id === admin.id || id === member.id);
    expect(usersById.map(({ id }) => id)).toEqual([member.id, admin.id]);
    expect(usersById[1]).toEqual({
      id: admin.id, name: admin.name, role: "admin", accountStatus: "active",
      createdAt: now, updatedAt: promotedAt, providerLogin: "github-ops-admin", providerSubject: "ops-admin",
    });
    const renewed = await completeGitHubOAuthLogin(db, loginInput("ops-admin", undefined, { now: promotedAt }));
    await expect(resolveActiveSession(db, { ...auth, sessionToken: renewed.sessionToken }))
      .resolves.toMatchObject({ user: { id: admin.id, role: "admin" } });

    const audit = { actorUserId: admin.id };
    for (const ttlMs of [MIN_PAT_TTL_MS - 1, 30 * 86_400_000 + 1, NaN, 60_000.5]) {
      await expect(createInvitation(db, { pepper, audit, ttlMs, now }))
        .rejects.toMatchObject({ code: "INVITE_INVALID_TTL" });
    }
    const createdAt = later(11);
    const { invitation, token } = await createInvitation(db, { pepper, audit, createdByUserId: admin.id, now: createdAt });
    invitationIds.push(invitation.id);
    const revokedAt = later(12);
    expect(await revokeInvitation(db, { invitationId: -1, audit, now: revokedAt })).toBeNull();
    expect(await revokeInvitation(db, { invitationId: invitation.id, audit, now: revokedAt }))
      .toMatchObject({ revokedAt });
    const invitations = await listInvitations(db, {});
    const listed = invitations.find(({ id }) => id === invitation.id);
    expect(listed).toEqual({
      id: invitation.id, createdByUserId: admin.id, createdAt, expiresAt: invitation.expiresAt,
      revokedAt, boundGithubUserId: null, consumedByUserId: null, consumedAt: null,
    });
    const events = await readActorAudit(admin.id);
    expect(events.map(({ action }) => action)).toEqual(["invite.create", "invite.revoke"]);
    expect(events[0]).toMatchObject({
      actorKind: "admin", outcome: "success", targetType: "invitation", targetId: String(invitation.id),
      metadata: { invitationId: invitation.id, expiresAt: invitation.expiresAt.toISOString() },
    });
    expect(JSON.stringify(events)).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(invitation.tokenHash);
  });

  it("disables another user, revokes all their credentials and audits the counts", async () => {
    const { user: admin } = await registerUser("disable-admin");
    await bootstrapAdminUser(db, { userId: admin.id, now });
    const target = await registerUser("disable-target");
    const secondSession = await completeGitHubOAuthLogin(db, loginInput("disable-target"));
    const patInput = { pepper, userId: target.user.id, label: "CLI", now };
    const pats = await Promise.all([
      createPersonalAccessToken(db, patInput),
      createPersonalAccessToken(otherDb, patInput),
    ]);
    const encryptionKey = Buffer.alloc(32, 1);
    const accessToken = "synthetic-github-credential";
    const credential = { userId: target.user.id, encryptionKey, now };
    const storedCredential = await upsertGitHubCredential(db, {
      ...credential, providerSubject: "disable-target", accessToken, grantedScopes: "", expiresAt: later(1000),
    });
    expect(storedCredential.encryptedAccessToken).not.toContain(accessToken);
    expect(await resolveActiveGitHubCredential(db, credential)).toMatchObject({ accessToken });
    expect(await resolveActiveGitHubCredential(db, { ...credential, now: later(1000) })).toBeNull();

    const enqueueFixture = async (input: EnqueueJobInput) => {
      const job = await enqueueJob(db, input);
      jobIds.push(job.id);
      return job;
    };
    const job = { type: "auth-integration", idempotencyKey: "disable-account" };
    const targetJob = await enqueueFixture({ ...job, userId: target.user.id });
    const retryJob = await enqueueFixture({ ...job, idempotencyKey: "disable-account-retry", userId: target.user.id });
    const otherJob = await enqueueFixture({ ...job, userId: admin.id });
    const systemJob = await enqueueFixture({ ...job, principalKind: "system", principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY });
    await db.update(schema.jobs).set({ status: "retry_wait" }).where(eq(schema.jobs.id, retryJob.id));
    const disabledAt = later(100);
    const input = { adminUserId: admin.id, targetUserId: target.user.id, now: disabledAt };
    await expect(disableUserAccount(db, { ...input, targetUserId: admin.id }))
      .rejects.toMatchObject({ code: "CANNOT_DISABLE_SELF" });
    await expect(disableUserAccount(db, { ...input, targetUserId: -1 }))
      .rejects.toMatchObject({ code: "USER_NOT_FOUND" });

    expect(await disableUserAccount(db, input)).toEqual({
      user: { id: target.user.id, name: target.user.name, role: "member", accountStatus: "disabled" },
      revokedSessions: 2, revokedPats: 2, revokedGitHubCredentials: 1, cancelledJobs: 2,
    });
    const storedSessions = await db.select({ revokedAt: schema.sessions.revokedAt }).from(schema.sessions)
      .where(eq(schema.sessions.userId, target.user.id));
    expect(storedSessions).toEqual([{ revokedAt: disabledAt }, { revokedAt: disabledAt }]);
    const storedPats = await listPersonalAccessTokens(db, { userId: target.user.id });
    expect(storedPats.map(({ revokedAt }) => revokedAt)).toEqual([disabledAt, disabledAt]);

    expect(await resolveActiveGitHubCredential(db, { ...credential, now: disabledAt })).toBeNull();
    const [revokedCredential] = await db.select({ revokedAt: schema.githubCredentials.revokedAt })
      .from(schema.githubCredentials).where(eq(schema.githubCredentials.userId, target.user.id));
    expect(revokedCredential.revokedAt).toEqual(disabledAt);
    const updatedJobs = await db.select({ id: schema.jobs.id, status: schema.jobs.status })
      .from(schema.jobs).where(inArray(schema.jobs.id, jobIds));
    expect(updatedJobs).toHaveLength(4);
    expect(updatedJobs).toEqual(expect.arrayContaining([
      { id: targetJob.id, status: "cancelled" },
      { id: retryJob.id, status: "cancelled" },
      { id: otherJob.id, status: "queued" },
      { id: systemJob.id, status: "queued" },
    ]));

    const auth = { pepper, now: disabledAt };
    const [event] = await readActorAudit(admin.id);
    expect(event).toMatchObject({
      actorKind: "admin", action: "admin.user.disable", outcome: "success",
      targetType: "user", targetId: String(target.user.id),
      metadata: { previousStatus: "active", revokedSessions: 2, revokedPats: 2, revokedGitHubCredentials: 1, cancelledJobs: 2 },
    });
    const auditJson = JSON.stringify(event);
    expect(auditJson).not.toContain(accessToken);
    for (const { token } of pats) {
      expect(await resolveActivePersonalAccessToken(db, { ...auth, token, touch: true })).toBeNull();
      expect(auditJson).not.toContain(token);
      expect(auditJson).not.toContain(hashSecretToken(token, pepper));
    }
    for (const { sessionToken, csrfToken } of [target, secondSession]) {
      expect(await resolveActiveSession(db, { ...auth, sessionToken })).toBeNull();
      for (const secret of [sessionToken, csrfToken]) {
        expect(auditJson).not.toContain(secret);
        expect(auditJson).not.toContain(hashSecretToken(secret, pepper));
      }
    }
    expect(await disableUserAccount(db, { ...input, now: later(101) }))
      .toMatchObject({ revokedSessions: 0, revokedPats: 0, revokedGitHubCredentials: 0, cancelledJobs: 0 });
    await expect(bootstrapAdminUser(db, { userId: target.user.id, now: disabledAt }))
      .rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });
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
