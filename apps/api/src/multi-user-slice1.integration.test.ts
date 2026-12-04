import { Socket } from "node:net";
import { Readable } from "node:stream";
import {
  authIdentities,
  computePkceChallengeS256,
  createInvitation,
  generateOpaqueToken,
  hashSecretToken,
  invitations,
  oauthStates,
  repositories,
  revokeInvitation,
  revokeSessionByToken,
  sessions,
  users,
  userWatchedRepositories,
} from "@devscope/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubOAuthProvider } from "./auth-routes";

vi.mock("./env", () => { throw new Error("Integration must not load legacy .env files"); });
vi.mock("./scheduler", () => { throw new Error("Integration must not import the scheduler"); });

const connectionString = process.env.TEST_DATABASE_URL;
const origin = "https://devscope.test";
const otherOrigin = "https://cross-site.test";
const callbackUrl = origin + "/api/auth/oauth/callback";
const startPath = "/api/auth/oauth/start";
const callbackPath = "/api/auth/oauth/callback";
const logoutPath = "/api/auth/logout";
const pepper = "synthetic-slice1-integration-pepper";
const aliases = ["/trpc", "/api/trpc"] as const;
const baseTime = Date.parse("2026-12-04T00:00:00.000Z");
const dayMs = 24 * 60 * 60 * 1000;
const viewers = {
  a: { id: 810001, login: "synthetic-a", name: "Synthetic A" },
  b: { id: "810002", login: "synthetic-b", name: "Synthetic B", email: "synthetic-b@example.invalid" },
};
const schema = { authIdentities, invitations, oauthStates, repositories, sessions, users, userWatchedRepositories };
type Viewer = Awaited<ReturnType<GitHubOAuthProvider["fetchViewer"]>>;
type Login = { user: { id: number; role: "member"; name: string }; cookie: string; csrfToken: string };

const cookieNames = ["devscope_oauth_bind", "devscope_session", "devscope_csrf"] as const;

function setCookies(response: LightMyRequestResponse): string[] {
  const header = response.headers["set-cookie"];
  return typeof header === "string" ? [header] : header ?? [];
}

function cookieLine(response: LightMyRequestResponse, name: typeof cookieNames[number]): string {
  const header = setCookies(response).find((line) => line.startsWith(name + "="));
  expect(header).toBeDefined();
  return header!;
}

function cookiePair(header: string): string {
  return header.split(";")[0];
}

function cookieValue(pair: string): string {
  return pair.slice(pair.indexOf("=") + 1);
}

function data(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(200);
  return response.json().result.data;
}

describe.skipIf(!connectionString)("invite beta slice 1 over real Fastify and PostgreSQL", () => {
  let pool: pg.Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let app: FastifyInstance;
  let buildApiApp: typeof import("./app").buildApiApp;
  let ms: number;
  const queries: string[] = [];
  const fetchSpy = vi.fn(async () => { throw new Error("Unexpected fetch in isolated API tests"); });
  const unexpectedSocket = vi.fn(() => { throw new Error("Unexpected network connection in isolated API tests"); });
  const authorizations = new Map<string, { challenge: string; viewer: Viewer; grantedScope: string }>();
  const exchangedTokens = new Map<string, Viewer>();
  const now = () => new Date(ms);

  const provider = {
    buildAuthorizeUrl: vi.fn<GitHubOAuthProvider["buildAuthorizeUrl"]>(({ state, codeChallenge, redirectUri, scope }) => {
      const url = new URL("https://provider.example.invalid/login/oauth/authorize");
      url.search = new URLSearchParams({
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        redirect_uri: redirectUri,
        scope,
      }).toString();
      return url.href;
    }),
    exchangeCode: vi.fn<GitHubOAuthProvider["exchangeCode"]>(async ({ code, codeVerifier, redirectUri }) => {
      const authorization = authorizations.get(code);
      if (!authorization || redirectUri !== callbackUrl ||
          computePkceChallengeS256(codeVerifier) !== authorization.challenge) {
        throw new Error("Synthetic exchange rejected " + code);
      }
      authorizations.delete(code);
      const accessToken = "synthetic-provider-access-" + code;
      exchangedTokens.set(accessToken, authorization.viewer);
      return { accessToken, grantedScope: authorization.grantedScope };
    }),
    fetchViewer: vi.fn<GitHubOAuthProvider["fetchViewer"]>(async ({ accessToken }) => {
      const viewer = exchangedTokens.get(accessToken);
      if (!viewer) throw new Error("Synthetic viewer lookup rejected " + accessToken);
      exchangedTokens.delete(accessToken);
      return viewer;
    }),
  };

  beforeAll(async () => {
    const testUrl = new URL(connectionString!);
    expect(process.env.TEST_DATABASE_ADMIN_URL).toBeDefined();
    expect(testUrl.pathname).toMatch(/^\/devscope_test_[a-f0-9]{12}$/);
    const { hostname, port } = testUrl;
    const connect = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
      if (Number(args[0]) !== Number(port || 5432) || args[1] !== hostname) return unexpectedSocket();
      return Reflect.apply(connect, this, args);
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("DATABASE_URL", undefined);
    ({ buildApiApp } = await import("./app"));
    pool = new pg.Pool({ connectionString, max: 3 });
    db = drizzle(pool, { schema, logger: { logQuery: (query) => queries.push(query) } });
    const version = await pool.query<{ version: string }>("select current_setting('server_version_num') as version");
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(unexpectedSocket).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    ms = baseTime;
    queries.length = 0;
    authorizations.clear();
    exchangedTokens.clear();
    vi.clearAllMocks();
    app = buildApiApp({ mode: "invite-beta", db, origin, sessionPepper: pepper, oauthCallbackUrl: callbackUrl,
      oauthProvider: provider, now });
  });

  afterEach(async () => {
    await app?.close();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(unexpectedSocket).not.toHaveBeenCalled();
    if (!db) return;
    await db.delete(userWatchedRepositories);
    await db.delete(repositories);
    await db.delete(oauthStates);
    await db.delete(invitations);
    await db.delete(sessions);
    await db.delete(authIdentities);
    await db.delete(users);
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  const invite = (ttlMs?: number) => createInvitation(db, { pepper, now: now(), ttlMs });

  async function authSnapshot() {
    return {
      users: await db.select().from(users).orderBy(users.id),
      identities: await db.select().from(authIdentities).orderBy(authIdentities.id),
      sessions: await db.select().from(sessions).orderBy(sessions.id),
      invitations: await db.select().from(invitations).orderBy(invitations.id),
    };
  }

  async function invitationById(id: number) {
    const [row] = await db.select().from(invitations).where(eq(invitations.id, id));
    return row;
  }

  async function start(inviteToken?: string) {
    const response = await app.inject({ method: "POST", url: startPath, headers: { origin },
      payload: inviteToken === undefined ? {} : { inviteToken } });
    expect(response.statusCode).toBe(200);
    const { authorizeUrl, state } = response.json<{ authorizeUrl: string; state: string }>();
    const url = new URL(authorizeUrl);
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("redirect_uri")).toBe(callbackUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("");
    const header = cookieLine(response, "devscope_oauth_bind");
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/api/auth/oauth", "Max-Age=600"]) {
      expect(header.split("; ")).toContain(attr);
    }
    if (inviteToken) {
      expect(response.body).not.toContain(inviteToken);
      expect(header).not.toContain(inviteToken);
    }
    return { state, binding: cookiePair(header), challenge: url.searchParams.get("code_challenge")! };
  }

  function issueCode(handshake: Awaited<ReturnType<typeof start>>, viewer: Viewer, grantedScope = "") {
    const code = "synthetic-code-" + generateOpaqueToken();
    authorizations.set(code, { challenge: handshake.challenge, viewer, grantedScope });
    return code;
  }

  function callback(query: Record<string, string>, cookie?: string) {
    return app.inject({ url: callbackPath + "?" + new URLSearchParams(query),
      headers: cookie ? { cookie } : undefined });
  }

  function expectFailedCallback(response: LightMyRequestResponse, statusCode: number) {
    expect(response.statusCode).toBe(statusCode);
    expect(response.json()).toEqual({ error: expect.any(String) });
    const headers = setCookies(response);
    expect(headers).toHaveLength(1);
    expect(headers[0]).toMatch(/^devscope_oauth_bind=; .*Max-Age=0/);
    expect(response.body).not.toMatch(/synthetic-code|synthetic-provider-access|pepper|stack/);
  }

  async function login(viewer: Viewer, inviteToken?: string, previous?: Login): Promise<Login> {
    const handshake = await start(inviteToken);
    const code = issueCode(handshake, viewer);
    const response = await callback({
      code, state: handshake.state, githubId: "900000", login: "spoofed", email: "spoofed@example.invalid",
      userId: "900000", redirectUri: otherOrigin + "/untrusted",
    }, [handshake.binding, previous?.cookie].filter(Boolean).join("; "));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      authenticated: true, user: { id: expect.any(Number), role: "member", name: viewer.name },
      csrfToken: expect.any(String),
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(cookieLine(response, "devscope_oauth_bind")).toContain("Max-Age=0");
    const sessionHeader = cookieLine(response, "devscope_session");
    const csrfHeader = cookieLine(response, "devscope_csrf");
    for (const header of [sessionHeader, csrfHeader]) {
      for (const attr of ["Secure", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) {
        expect(header.split("; ")).toContain(attr);
      }
    }
    expect(sessionHeader).toContain("HttpOnly");
    expect(csrfHeader).not.toContain("HttpOnly");
    const { user, csrfToken } = response.json<{ user: Login["user"]; csrfToken: string }>();
    expect(cookieValue(cookiePair(csrfHeader))).toBe(csrfToken);
    expect(response.body).not.toContain(cookieValue(cookiePair(sessionHeader)));
    expect(response.body).not.toContain("synthetic-provider-access");
    expect(provider.fetchViewer).toHaveBeenLastCalledWith({ accessToken: "synthetic-provider-access-" + code });
    return { user, cookie: cookiePair(sessionHeader), csrfToken };
  }

  it("stores only hashes for invitation and browser binding and admits A without email and B with email", async () => {
    const aInvite = await invite();
    const pending = await start(aInvite.token);
    const [state] = await db.select().from(oauthStates).where(eq(oauthStates.stateHash, hashSecretToken(pending.state, pepper)));
    expect(state).toMatchObject({
      browserBindingHash: hashSecretToken(cookieValue(pending.binding), pepper),
      inviteTokenHash: hashSecretToken(aInvite.token, pepper),
      consumedAt: null,
    });
    expect(JSON.stringify(state)).not.toContain(aInvite.token);
    expect((await invitationById(aInvite.invitation.id)).consumedAt).toBeNull();

    const bInvite = await invite();
    const a = await login(viewers.a, aInvite.token);
    const b = await login(viewers.b, bInvite.token);
    expect(a.user.id).not.toBe(b.user.id);
    expect(a.cookie).not.toBe(b.cookie);
    const stored = await authSnapshot();
    expect(stored.users).toMatchObject([
      { id: a.user.id, email: null, role: "member" },
      { id: b.user.id, email: viewers.b.email, role: "member" },
    ]);
    expect(stored.identities).toMatchObject([
      { providerSubject: String(viewers.a.id), providerLogin: viewers.a.login, grantedScopes: "" },
      { providerSubject: viewers.b.id, providerLogin: viewers.b.login, grantedScopes: "" },
    ]);
    expect(stored.sessions).toMatchObject([a, b].map((login) => ({
      userId: login.user.id,
      sessionTokenHash: hashSecretToken(cookieValue(login.cookie), pepper),
      csrfTokenHash: hashSecretToken(login.csrfToken, pepper),
    })));
    expect(stored.invitations).toMatchObject([
      { consumedByUserId: a.user.id, boundGithubUserId: String(viewers.a.id), consumedAt: now() },
      { consumedByUserId: b.user.id, boundGithubUserId: viewers.b.id, consumedAt: now() },
    ]);
  });

  it("rejects OAuth start wrong method, cross-site origin and invite query or invalid body", async () => {
    const initial = await authSnapshot();
    const requests: Array<[InjectOptions, number]> = [
      [{ method: "GET", url: startPath, headers: { origin } }, 405],
      [{ method: "PUT", url: startPath, headers: { origin } }, 405],
      [{ method: "POST", url: startPath }, 403],
      [{ method: "POST", url: startPath, headers: { origin: otherOrigin } }, 403],
      [{ method: "POST", url: startPath + "?invite=synthetic", headers: { origin } }, 400],
      [{ method: "POST", url: startPath + "?%69nviteToken=synthetic", headers: { origin } }, 400],
      ...[42, "", " \t"].map((inviteToken): [InjectOptions, number] =>
        [{ method: "POST", url: startPath, headers: { origin }, payload: { inviteToken } }, 400]),
    ];
    for (const [request, statusCode] of requests) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(statusCode);
      expect(setCookies(response)).toEqual([]);
    }
    expect(await db.select().from(oauthStates)).toEqual([]);
    expect(await authSnapshot()).toEqual(initial);
    expect(provider.buildAuthorizeUrl).not.toHaveBeenCalled();
  });

  it("rejects missing, wrong, expired and replayed states and browser binding before provider calls", async () => {
    const invitation = await invite();
    const initial = await authSnapshot();
    const handshake = await start(invitation.token);
    const code = issueCode(handshake, viewers.a);
    const { state, binding } = handshake;
    const wrongMethod = await app.inject({ method: "POST", url: callbackPath, headers: { cookie: binding } });
    expect(wrongMethod.statusCode).toBe(405);
    expectFailedCallback(await callback({ state }, binding), 400);
    expectFailedCallback(await callback({ code }, binding), 400);
    expectFailedCallback(await callback({ code, state }), 401);
    expectFailedCallback(await callback({ code, state }, binding + "; " + binding), 401);
    expectFailedCallback(await callback({ code, state }, "devscope_oauth_bind=" + generateOpaqueToken()), 401);
    expectFailedCallback(await callback({ code, state: generateOpaqueToken() }, binding), 401);
    expect(provider.exchangeCode).not.toHaveBeenCalled();
    expect(provider.fetchViewer).not.toHaveBeenCalled();
    expect(await authSnapshot()).toEqual(initial);

    expect((await callback({ code, state }, binding)).statusCode).toBe(200);
    const loggedIn = await authSnapshot();
    expectFailedCallback(await callback({ code, state }, binding), 401);
    expect(provider.exchangeCode).toHaveBeenCalledTimes(1);
    expect(provider.fetchViewer).toHaveBeenCalledTimes(1);
    const expired = await start();
    const expiredCode = issueCode(expired, viewers.a);
    ms += 600_000;
    expectFailedCallback(await callback({ code: expiredCode, state: expired.state }, expired.binding), 401);
    expect(provider.exchangeCode).toHaveBeenCalledTimes(1);
    expect(await authSnapshot()).toEqual(loggedIn);
  });

  it("rejects invalid or reused codes, wrong PKCE and expanded scopes without consuming the invite", async () => {
    const invitation = await invite();
    const initial = await authSnapshot();
    const handshake = await start(invitation.token);
    expectFailedCallback(await callback({ code: "synthetic-code-invalid", state: handshake.state }, handshake.binding), 401);
    expectFailedCallback(await callback({ code: issueCode(handshake, viewers.a), state: handshake.state }, handshake.binding), 401);
    expect(provider.exchangeCode).toHaveBeenCalledTimes(1);
    expect(provider.fetchViewer).not.toHaveBeenCalled();

    const wrongPkce = await start(invitation.token);
    const codeForAnotherState = issueCode(handshake, viewers.a);
    expectFailedCallback(await callback({ code: codeForAnotherState, state: wrongPkce.state }, wrongPkce.binding), 401);

    let usedCode = "";
    for (const scope of ["  READ:USER  ", "repo", " , read:user, REPO read:user "]) {
      const attempt = await start(invitation.token);
      usedCode = issueCode(attempt, viewers.a, scope);
      expectFailedCallback(await callback({ code: usedCode, state: attempt.state }, attempt.binding), 403);
      expect(await authSnapshot()).toEqual(initial);
    }
    const replay = await start(invitation.token);
    expect(authorizations.has(usedCode)).toBe(false);
    expectFailedCallback(await callback({ code: usedCode, state: replay.state }, replay.binding), 401);
    expect(provider.fetchViewer).not.toHaveBeenCalled();

    const lookupFailure = await start(invitation.token);
    provider.fetchViewer.mockRejectedValueOnce(new Error("synthetic-provider-access secret"));
    expectFailedCallback(await callback({ code: issueCode(lookupFailure, viewers.a), state: lookupFailure.state },
      lookupFailure.binding), 401);
    expect(await authSnapshot()).toEqual(initial);
  });

  it("rejects missing, invalid, expired, revoked and bound invitations before creating an account", async () => {
    const expired = await invite(60_000);
    const revoked = await invite();
    const bound = await invite();
    await revokeInvitation(db, { invitationId: revoked.invitation.id, now: now() });
    await db.update(invitations).set({ boundGithubUserId: viewers.b.id }).where(eq(invitations.id, bound.invitation.id));
    ms += 60_000;
    const initial = await authSnapshot();
    for (const [invitationToken, error] of [
      [undefined, "INVITE_REQUIRED"],
      [generateOpaqueToken(), "INVITE_INVALID"],
      [expired.token, "INVITE_EXPIRED"],
      [revoked.token, "INVITE_REVOKED"],
      [bound.token, "INVITE_BOUND_MISMATCH"],
    ] as const) {
      const handshake = await start(invitationToken);
      const response = await callback({ code: issueCode(handshake, viewers.a), state: handshake.state }, handshake.binding);
      expectFailedCallback(response, 403);
      expect(response.json()).toEqual({ error });
      expect(await authSnapshot()).toEqual(initial);
    }
  });

  it("blocks cross-account reuse and rotates an existing account session without spending a fresh invite", async () => {
    const first = await invite();
    const a = await login(viewers.a, first.token);
    const initial = await authSnapshot();
    const replay = await start(first.token);
    const rejected = await callback({ code: issueCode(replay, viewers.b), state: replay.state }, replay.binding + "; " + a.cookie);
    expectFailedCallback(rejected, 403);
    expect(rejected.json()).toEqual({ error: "INVITE_CONSUMED" });
    expect(await authSnapshot()).toEqual(initial);

    const unused = await invite();
    const rotated = await login(viewers.a, unused.token, a);
    expect(rotated.user).toEqual(a.user);
    expect(rotated.cookie).not.toBe(a.cookie);
    expect(rotated.csrfToken).not.toBe(a.csrfToken);
    expect(await invitationById(unused.invitation.id)).toMatchObject({ consumedAt: null, consumedByUserId: null });
    for (const alias of aliases) {
      const url = alias + "/getRepositories";
      expect((await app.inject({ url, headers: { cookie: a.cookie } })).statusCode).toBe(401);
      expect(data(await app.inject({ url, headers: { cookie: rotated.cookie } }))).toEqual([]);
    }
    const withoutInvite = await login(viewers.a, undefined, rotated);
    expect(withoutInvite.user).toEqual(a.user);
  });

  it("rolls back invitation, identity and user when creating the session fails", async () => {
    const invitation = await invite();
    const initial = await authSnapshot();
    const handshake = await start(invitation.token);
    await db.execute(sql`alter table sessions add constraint synthetic_slice1_session_failure check (false) not valid`);
    try {
      expectFailedCallback(await callback({
        code: issueCode(handshake, viewers.a), state: handshake.state,
      }, handshake.binding), 401);
      expect(await authSnapshot()).toEqual(initial);
    } finally {
      await db.execute(sql`alter table sessions drop constraint synthetic_slice1_session_failure`);
    }
    const a = await login(viewers.a, invitation.token);
    expect((await invitationById(invitation.invitation.id)).consumedByUserId).toBe(a.user.id);
  });

  it("requires an active cookie session, matching Origin and header CSRF for logout", async () => {
    const a = await login(viewers.a, (await invite()).token);
    const initial = await authSnapshot();
    const cookie = a.cookie + "; devscope_csrf=" + a.csrfToken;
    const requests: Array<[InjectOptions, number]> = [
      [{ method: "GET", url: logoutPath, headers: { cookie, origin, "x-csrf-token": a.csrfToken } }, 405],
      [{ method: "POST", url: logoutPath, headers: { origin, "x-csrf-token": a.csrfToken } }, 401],
      [{ method: "POST", url: logoutPath, headers: { cookie, origin } }, 403],
      [{ method: "POST", url: logoutPath, headers: { cookie, origin, "x-csrf-token": generateOpaqueToken() } }, 403],
      [{ method: "POST", url: logoutPath, headers: { cookie, origin: otherOrigin, "x-csrf-token": a.csrfToken } }, 403],
    ];
    ms += 1000;
    for (const [request, statusCode] of requests) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(statusCode);
      expect(setCookies(response)).toEqual([]);
      expect(await authSnapshot()).toEqual(initial);
    }
    const response = await app.inject({ method: "POST", url: logoutPath,
      headers: { cookie: a.cookie, origin, "x-csrf-token": a.csrfToken } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    for (const name of ["devscope_session", "devscope_csrf"] as const) {
      expect(cookieLine(response, name)).toMatch(new RegExp("^" + name + "=; .*Max-Age=0"));
    }
    for (const alias of aliases) {
      expect((await app.inject({ url: alias + "/getRepositories", headers: { cookie } })).statusCode).toBe(401);
    }
  });

  async function seedRepositoryWatches() {
    const a = await login(viewers.a, (await invite()).token);
    const b = await login(viewers.b, (await invite()).token);
    const [shared, onlyA, onlyB] = await db.insert(repositories).values(
      ["shared", "only-a", "only-b"].map((name, index) => ({
        name,
        owner: "synthetic",
        fullName: "synthetic/" + name,
        url: "https://github.example.invalid/synthetic/" + name,
        githubRepositoryId: String(910001 + index),
        stars: 3 - index,
      })),
    ).returning();
    await db.insert(userWatchedRepositories).values([
      { userId: a.user.id, repoId: shared.id, repoFullName: shared.fullName, notes: "A shared initial" },
      { userId: a.user.id, repoId: onlyA.id, repoFullName: onlyA.fullName, notes: "A private initial" },
      { userId: b.user.id, repoId: shared.id, repoFullName: shared.fullName, notes: "B shared initial" },
      { userId: b.user.id, repoId: onlyB.id, repoFullName: onlyB.fullName, notes: "B private initial" },
    ]);
    return { a, b, shared, onlyA, onlyB };
  }

  function watchedRows() {
    return db.select().from(userWatchedRepositories).orderBy(userWatchedRepositories.id);
  }

  function writeHeaders(login: Login) {
    return { cookie: login.cookie, origin, "x-csrf-token": login.csrfToken };
  }

  it("isolates both owners over both aliases and rejects forged, expired, revoked and wrong-cookie access", async () => {
    const { a, b, shared, onlyA, onlyB } = await seedRepositoryWatches();
    const initial = await watchedRows();
    const actors = [
      { login: a, own: onlyA, foreign: onlyB },
      { login: b, own: onlyB, foreign: onlyA },
    ];
    for (const [index, alias] of aliases.entries()) {
      const ordered = index === 0 ? actors : [...actors].reverse();
      for (const { login, own, foreign } of ordered) {
        const current = await watchedRows();
        const response = await app.inject({ url: alias + "/getRepositories", headers: { cookie: login.cookie } });
        expect(data(response)).toMatchObject(current.filter((row) => row.userId === login.user.id)
          .map(({ repoId, notes }) => ({ id: repoId, note: notes })));
        expect(data(response).map((row: { id: number }) => row.id)).toEqual([shared.id, own.id]);

        const note = alias + " " + login.user.name;
        expect(data(await app.inject({ method: "POST", url: alias + "/updateRepoNote",
          headers: writeHeaders(login), payload: { repoId: shared.id, note } }))).toEqual({ success: true });
        const after = await watchedRows();
        const mine = after.find((row) => row.userId === login.user.id && row.repoId === shared.id)!;
        expect(mine.notes).toBe(note);
        expect(after.filter((row) => row.id !== mine.id)).toEqual(current.filter((row) => row.id !== mine.id));

        const cross = await app.inject({ method: "POST", url: alias + "/updateRepoNote",
          headers: writeHeaders(login), payload: { repoId: foreign.id, note: "cross-owner write" } });
        expect(cross.statusCode).toBe(404);
        expect(cross.json()).toMatchObject({ error: { message: "Resource not found", data: { code: "NOT_FOUND" } } });
        expect(cross.body).not.toMatch(/"stack"|owner|cross-owner write/);
        expect(await watchedRows()).toEqual(after);
      }
    }
    expect((await watchedRows()).filter((row) => row.repoId !== shared.id))
      .toEqual(initial.filter((row) => row.repoId !== shared.id));

    const current = await watchedRows();
    for (const alias of aliases) {
      const readUrl = alias + "/getRepositories";
      const writeUrl = alias + "/updateRepoNote";
      const payload = { repoId: shared.id, note: "must not persist", userId: b.user.id };
      const attempts: Array<[InjectOptions, number]> = [
        [{ url: readUrl + "?userId=" + a.user.id, headers: { "x-user-id": String(a.user.id),
          authorization: "Bearer " + cookieValue(a.cookie) } }, 401],
        [{ method: "POST", url: writeUrl, headers: { origin, "x-csrf-token": a.csrfToken }, payload }, 401],
        [{ url: readUrl, headers: { cookie: a.cookie, "x-user-id": String(b.user.id) } }, 403],
        [{ url: readUrl + "?userId=" + b.user.id, headers: { cookie: a.cookie } }, 403],
        [{ method: "POST", url: writeUrl, headers: writeHeaders(a), payload }, 403],
        [{ url: readUrl, headers: { cookie: a.cookie + "; " + b.cookie } }, 401],
        [{ url: readUrl, headers: { cookie: "devscope_session=" + generateOpaqueToken() } }, 401],
      ];
      for (const [request, statusCode] of attempts) {
        const before = queries.length;
        const response = await app.inject(request);
        expect(response.statusCode).toBe(statusCode);
        expect(response.json()).not.toHaveProperty("result");
        expect(queries.slice(before).every((query) => query.includes('from "sessions"'))).toBe(true);
      }
    }

    await revokeSessionByToken(db, { pepper, sessionToken: cookieValue(b.cookie), now: now() });
    ms += 7 * dayMs;
    for (const alias of aliases) {
      for (const login of [a, b]) {
        const before = queries.length;
        expect((await app.inject({ url: alias + "/getRepositories", headers: { cookie: login.cookie } })).statusCode).toBe(401);
        expect((await app.inject({ method: "POST", url: alias + "/updateRepoNote",
          headers: writeHeaders(login), payload: { repoId: shared.id, note: "inactive session write" } })).statusCode).toBe(401);
        expect(queries.slice(before)).toEqual([expect.stringContaining('from "sessions"'), expect.stringContaining('from "sessions"')]);
      }
    }
    expect(await watchedRows()).toEqual(current);
  });

  it.each(aliases)("%s rejects a write when logout revokes the session during body parsing", async (alias) => {
    const { a, shared } = await seedRepositoryWatches();
    const initialRows = await watchedRows();
    const headers = writeHeaders(a);
    const body = JSON.stringify({ repoId: shared.id, note: "must not persist after logout" });
    let logout: Promise<LightMyRequestResponse> | undefined;
    const payload = new Readable({
      read() {
        if (logout) return;
        logout = app.inject({ method: "POST", url: logoutPath, headers });
        void logout.then(() => {
          this.push(body);
          this.push(null);
        }, (error: Error) => this.destroy(error));
      },
    });

    const response = await app.inject({ method: "POST", url: alias + "/updateRepoNote",
      headers: { ...headers, "content-type": "application/json" }, payload });
    expect((await logout)?.statusCode).toBe(200);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { data: { code: "UNAUTHORIZED", httpStatus: 401 } } });
    expect(await watchedRows()).toEqual(initialRows);
  });

  it.each(aliases)("%s handles admitted single and batch queries and writes with per-item ownership", async (alias) => {
    const { a, b, shared, onlyA, onlyB } = await seedRepositoryWatches();
    const url = (path: string) => alias + "/" + path;
    const before = queries.length;
    const health = await app.inject({ url: url("health"), headers: { origin } });
    expect(data(health)).toEqual({ status: "ok", timestamp: expect.any(String) });
    expect(health.headers["access-control-allow-origin"]).toBe(origin);
    expect(health.headers["access-control-allow-credentials"]).toBe("true");
    const healthBatch = await app.inject(url("health,health?batch=1"));
    expect(healthBatch.statusCode).toBe(200);
    expect(healthBatch.json()).toEqual(Array.from({ length: 2 }, () => ({
      result: { data: { status: "ok", timestamp: expect.any(String) } },
    })));
    expect(queries.slice(before)).toEqual([]);

    const query = new URLSearchParams({ batch: "1", input: JSON.stringify({ 1: { json: { limit: 1 } } }) });
    const authenticatedBatch = await app.inject({ url: url("health,getRepositories?" + query),
      headers: { cookie: a.cookie } });
    expect(authenticatedBatch.statusCode).toBe(200);
    expect(authenticatedBatch.json()).toMatchObject([
      { result: { data: { status: "ok" } } },
      { result: { data: [{ id: shared.id, note: "A shared initial" }] } },
    ]);
    const oneItemBatch = await app.inject({ url: url("getRepositories?batch=1"), headers: { cookie: b.cookie } });
    expect(oneItemBatch.statusCode).toBe(200);
    expect(oneItemBatch.json()).toMatchObject([{ result: { data: [{ id: shared.id }, { id: onlyB.id }] } }]);

    const initial = await watchedRows();
    const mutationUrl = url("updateRepoNote");
    const batchUrl = url("updateRepoNote,updateRepoNote?batch=1");
    expect(data(await app.inject({ method: "POST", url: mutationUrl, headers: writeHeaders(b),
      payload: { json: { repoId: shared.id, note: "single B" } } }))).toEqual({ success: true });
    const batch = await app.inject({ method: "POST", url: batchUrl, headers: writeHeaders(a), payload: {
      0: { json: { repoId: shared.id, note: "batch A shared" } },
      1: { json: { repoId: onlyA.id, note: "batch A private" } },
    } });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toEqual([{ result: { data: { success: true } } }, { result: { data: { success: true } } }]);
    expect((await watchedRows()).map((row) => row.notes)).toEqual([
      "batch A shared", "batch A private", "single B", "B private initial",
    ]);

    const mixed = await app.inject({ method: "POST", url: batchUrl, headers: writeHeaders(a), payload: {
      0: { json: { repoId: onlyB.id, note: "must not persist" } },
      1: { json: { repoId: shared.id, note: "permitted in mixed-owner batch" } },
    } });
    expect(mixed.statusCode).toBe(200);
    expect(mixed.json()).toEqual([
      { error: { code: -32004, data: { code: "NOT_FOUND", httpStatus: 404 }, message: "Resource not found" } },
      { result: { data: { success: true } } },
    ]);
    const written = await watchedRows();
    expect(written.find((row) => row.repoId === onlyB.id)).toEqual(initial.find((row) => row.repoId === onlyB.id));
    expect(written.find((row) => row.repoId === shared.id && row.userId === a.user.id)?.notes)
      .toBe("permitted in mixed-owner batch");

    const invalid = await app.inject({ method: "POST", url: mutationUrl, headers: writeHeaders(a),
      payload: { repoId: "invalid", note: "must not persist" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { data: { code: "BAD_REQUEST" } } });
    expect(await watchedRows()).toEqual(written);
  });

  it.each(aliases)("%s rejects whole batches before dispatch for route, method, session, CSRF and Origin", async (alias) => {
    const { a, b, shared } = await seedRepositoryWatches();
    const handshake = await start();
    const code = issueCode(handshake, viewers.a);
    const url = (path: string) => alias + "/" + path;
    const headers = writeHeaders(a);
    const mutation = { repoId: shared.id, note: "must never run" };
    const payload = { 0: { json: mutation }, 1: { json: mutation } };
    const initialRows = await watchedRows();
    const initialAuth = await authSnapshot();
    ms += 1000;
    const noQueries: Array<[InjectOptions, number]> = [
      [{ url: url("") }, 400],
      [{ url: url("health,,getRepositories"), headers }, 400],
      [{ url: url("greet"), headers }, 403],
      [{ url: url("graph.getRebuildGraphStatus"), headers }, 403],
      [{ url: url("getRepositories,greet?batch=1"), headers }, 403],
      [{ method: "POST", url: url("externalResources.requestContent"), headers, payload: mutation }, 403],
      [{ method: "POST", url: url("updateRepoNote,externalResources.requestContent?batch=1"), headers, payload }, 403],
      [{ method: "POST", url: url("health"), headers, payload: {} }, 405],
      [{ method: "POST", url: url("getRepositories,health?batch=1"), headers, payload }, 405],
      [{ url: url("updateRepoNote"), headers }, 405],
      [{ url: url("updateRepoNote,updateRepoNote?batch=1"), headers }, 405],
      [{ url: url("getRepositories,updateRepoNote?batch=1"), headers }, 405],
      [{ method: "POST", url: url("updateRepoNote,health?batch=1"), headers, payload }, 405],
      [{ method: "PATCH", url: url("updateRepoNote"), headers, payload: mutation }, 405],
      [{ method: "HEAD", url: url("health"), headers }, 405],
      [{ method: "OPTIONS", url: url("health"), headers: { origin: otherOrigin, "access-control-request-method": "GET" } }, 405],
      [{ url: url("health,getRepositories?batch=1"), headers: { origin } }, 401],
      [{ method: "POST", url: url("updateRepoNote,updateRepoNote?batch=1"), headers: { origin }, payload }, 401],
    ];
    for (const [request, statusCode] of noQueries) {
      const before = queries.length;
      const response = await app.inject(request);
      expect(response.statusCode).toBe(statusCode);
      expect(response.body).not.toContain('"result"');
      expect(queries.slice(before)).toEqual([]);
    }

    for (const rejectedHeaders of [
      { cookie: headers.cookie + "; devscope_csrf=" + a.csrfToken, origin },
      { ...headers, "x-csrf-token": b.csrfToken },
      { ...headers, "x-csrf-token": generateOpaqueToken() },
      { ...headers, "x-csrf-token": handshake.state },
      { ...headers, "x-csrf-token": code },
      { ...headers, origin: otherOrigin },
      { cookie: headers.cookie, "x-csrf-token": a.csrfToken },
    ]) {
      for (const path of ["updateRepoNote", "updateRepoNote,updateRepoNote?batch=1"]) {
        const before = queries.length;
        const response = await app.inject({ method: "POST", url: url(path), headers: rejectedHeaders,
          payload: path.includes(",") ? payload : mutation });
        expect(response.statusCode).toBe(403);
        expect(response.json()).not.toHaveProperty("result");
        if (rejectedHeaders.origin !== origin) {
          expect(queries.slice(before)).toEqual([]);
          expect(response.headers["access-control-allow-origin"]).toBeUndefined();
        } else {
          expect(queries.slice(before)).toEqual([expect.stringContaining('from "sessions"')]);
        }
      }
    }
    expect(await watchedRows()).toEqual(initialRows);
    expect(await authSnapshot()).toEqual(initialAuth);
  });

  it("does not expose unmigrated direct handlers or give non-allowlisted origins CORS approval", async () => {
    const a = await login(viewers.a, (await invite()).token);
    const before = queries.length;
    for (const [method, url] of [
      ["GET", "/docs"],
      ["GET", "/api/endpoints"],
      ["POST", "/api/agent/workflow/stream"],
    ] as const) {
      const res = await app.inject({ method, url, headers: writeHeaders(a) });
      expect(res.statusCode).toBe(404);
    }
    for (const alias of aliases) {
      const response = await app.inject({ url: alias + "/health", headers: { origin: otherOrigin } });
      expect(response.statusCode).toBe(200);
      expect(response.headers["access-control-allow-origin"]).toBeUndefined();
      expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
    }
    expect(queries.slice(before)).toEqual([]);
    for (const url of ["/api/workflow/status/exec-1", "/api/reports/exec-1"]) {
      expect((await app.inject({ url, headers: writeHeaders(a) })).statusCode).toBe(404);
    }
    expect(queries.length).toBeGreaterThan(before);
  });
});
