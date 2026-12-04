import { Socket } from "node:net";
import {
  DEFAULT_SESSION_ABSOLUTE_TTL_MS,
  auditEvents,
  bootstrapAdminUser,
  computePkceChallengeS256,
  createInvitation,
  generatePersonalAccessToken,
  hashSecretToken,
  personalAccessTokens,
  repositories,
  sessions,
  userWatchedRepositories,
  workflowExecutions,
  workflowReports,
  type Db,
} from "@devscope/db";
import type { CompetitiveAnalysisReport } from "@devscope/shared";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubOAuthProvider } from "./auth-routes";

vi.mock("./env", () => { throw new Error("Integration must not load legacy .env files"); });
vi.mock("./scheduler", () => { throw new Error("Integration must not load the scheduler"); });

const connectionString = process.env.TEST_DATABASE_URL;
const origin = "https://devscope.test";
const startPath = "/api/auth/oauth/start";
const callbackPath = "/api/auth/oauth/callback";
const callbackUrl = origin + callbackPath;
const mePath = "/api/auth/me";
const logoutPath = "/api/auth/logout";
const pepper = "synthetic-slice3a-integration-pepper";
const baseTime = Date.parse("2026-12-04T00:00:00.000Z");
const aliases = ["/trpc", "/api/trpc"] as const;
type Alias = typeof aliases[number];

const viewers = {
  a: { id: 830001, login: "slice3a-a", name: "Admin A", email: "slice3a-a@example.invalid" },
  b: { id: 830002, login: "slice3a-b", name: "Member B", email: "slice3a-b@example.invalid" },
  newcomer: { id: 830003, login: "slice3a-new", name: "Newcomer" },
};
type Account = keyof typeof viewers;
type Login = { user: { id: number; role: "admin" | "member"; name: string }; cookie: string; csrfToken: string };
type PatData = { pat: { id: number; scope: "read" | "write"; tokenPrefix: string }; token: string };
type IssuedInvitation = { invitation: { id: number }; token: string };
type Rotation = PatData & { sessionRotated: boolean; csrfToken: string };
type Headers = Record<string, string>;

const bearer = (token: string): Headers => ({ authorization: "Bearer " + token });
const readHeaders = (login: Login): Headers => ({ cookie: login.cookie });
const writeHeaders = (login: Login): Headers => ({ ...readHeaders(login), origin, "x-csrf-token": login.csrfToken });

function data<T>(response: LightMyRequestResponse): T {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: { data: T } }>().result.data;
}

function expectTrpcError(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error: { data: { code, httpStatus: status } } });
}

function cookieLines(response: LightMyRequestResponse): string[] {
  const lines = response.headers["set-cookie"];
  return typeof lines === "string" ? [lines] : lines ?? [];
}

function cookieLine(response: LightMyRequestResponse, name: string): string {
  const line = cookieLines(response).find((value) => value.startsWith(name + "="));
  expect(line).toBeDefined();
  return line!;
}

function workflowReport(executionId: string): CompetitiveAnalysisReport {
  return {
    executionId,
    reportId: "report-" + executionId,
    generatedAt: new Date(baseTime).toISOString(),
    analysisType: "single_repo",
    executiveSummary: { overview: "Synthetic " + executionId, keyFindings: [], recommendation: "watch", confidenceLevel: "low" },
    detailedAnalysis: {
      marketPosition: { leaders: [], challengers: [], niche: [], emerging: [] },
      technologyComparison: [],
      communityMetrics: [],
    },
    riskMatrix: { overallRisk: "low", risks: [] },
    investmentRecommendations: { watchList: [], avoidList: [], rationale: "Synthetic fixture" },
    dataSources: [],
    toolOutputs: [],
  };
}

const adminQueries = ["invite.list", "admin.users.list"];
const adminMutations = [
  ["invite.create", {}],
  ["invite.revoke", { invitationId: 1 }],
  ["admin.users.disable", { targetUserId: 1 }],
] as const;

describe.skipIf(!connectionString)("invite beta slice 3A over Fastify and isolated PostgreSQL 16", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let buildApiApp: typeof import("./app").buildApiApp;
  let a: Login;
  let b: Login;
  let ms: number;
  const now = () => new Date(ms);
  const queries: string[] = [];
  const secrets = new Set<string>();
  const challenges = new Map<Account, string>();
  const fetchSpy = vi.fn(async () => { throw new Error("Unexpected fetch in isolated API tests"); });
  const unexpectedSocket = vi.fn(() => { throw new Error("Unexpected network connection in isolated API tests"); });

  const provider: GitHubOAuthProvider = {
    buildAuthorizeUrl({ state, codeChallenge, redirectUri, scope }) {
      const url = new URL("https://provider.example.invalid/oauth/authorize");
      url.search = new URLSearchParams({
        state, code_challenge: codeChallenge, code_challenge_method: "S256", redirect_uri: redirectUri, scope,
      }).toString();
      return url.href;
    },
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const account = code as Account;
      const challenge = challenges.get(account);
      if (!challenge || redirectUri !== callbackUrl || computePkceChallengeS256(codeVerifier) !== challenge) {
        throw new Error("Synthetic exchange rejected");
      }
      challenges.delete(account);
      return { accessToken: account, grantedScope: "" };
    },
    async fetchViewer({ accessToken }) {
      if (!Object.hasOwn(viewers, accessToken)) throw new Error("Unexpected synthetic account");
      return viewers[accessToken as Account];
    },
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
    db = drizzle(pool, { logger: { logQuery: (query) => queries.push(query) } });
    const version = await pool.query<{ version: string }>("select current_setting('server_version_num') as version");
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);
  });

  beforeEach(async () => {
    ms = baseTime;
    queries.length = 0;
    secrets.clear();
    challenges.clear();
    vi.clearAllMocks();
    app = buildApiApp({ mode: "invite-beta", db, origin, sessionPepper: pepper, oauthCallbackUrl: callbackUrl,
      oauthProvider: provider, now });
    a = await signup("a");
    b = await signup("b");
    expect(a.user.role).toBe("member");
    expect(b.user.role).toBe("member");
    expect(a.user.id).not.toBe(b.user.id);
  });

  afterEach(async () => {
    await app?.close();
    try {
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(unexpectedSocket).not.toHaveBeenCalled();
      if (db) {
        const audit = JSON.stringify(await db.select().from(auditEvents));
        for (const secret of secrets) {
          expect(audit).not.toContain(secret);
          expect(audit).not.toContain(hashSecretToken(secret, pepper));
        }
        expect(audit).not.toMatch(/"(?:tokenHash|sessionToken|csrfToken|inviteToken|authorization|cookie|pepper)"/i);
      }
    } finally {
      if (db) await db.execute(sql`TRUNCATE audit_events, users, repositories, invitations, oauth_states CASCADE`);
    }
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

  function remember(secret: string) {
    expect(secret.length).toBeGreaterThanOrEqual(32);
    secrets.add(secret);
    return secret;
  }

  function loginFrom(response: LightMyRequestResponse): Login {
    expect(response.statusCode, response.body).toBe(200);
    const { user, csrfToken } = response.json<{ user: Login["user"]; csrfToken: string }>();
    remember(csrfToken);
    return { user, csrfToken, cookie: sessionCookieFrom(response) };
  }

  function sessionCookieFrom(response: LightMyRequestResponse) {
    const cookie = cookieLine(response, "devscope_session").split(";")[0];
    remember(cookie.slice("devscope_session=".length));
    return cookie;
  }

  async function oauth(account: Account, inviteToken?: string) {
    const start = await app.inject({
      method: "POST", url: startPath, headers: { origin }, payload: inviteToken ? { inviteToken } : {},
    });
    expect(start.statusCode, start.body).toBe(200);
    const { authorizeUrl, state } = start.json<{ authorizeUrl: string; state: string }>();
    challenges.set(account, new URL(authorizeUrl).searchParams.get("code_challenge")!);
    return app.inject({
      url: callbackPath + "?" + new URLSearchParams({ state, code: account }),
      headers: { cookie: cookieLine(start, "devscope_oauth_bind").split(";")[0] },
    });
  }

  async function signup(account: Account) {
    const { token } = await createInvitation(db, { pepper, now: now() });
    return loginFrom(await oauth(account, remember(token)));
  }

  const bootstrap = () => bootstrapAdminUser(db, { userId: a.user.id, now: now() });
  const auditByAction = (action: string) => db.select().from(auditEvents).where(eq(auditEvents.action, action));

  function get(url: string, headers?: Headers) {
    return app.inject({ url, headers });
  }

  function query(alias: Alias, path: string, headers?: Headers, input?: unknown) {
    const suffix = input === undefined ? "" : "?" + new URLSearchParams({ input: JSON.stringify(input) });
    return get(alias + "/" + path + suffix, headers);
  }

  function mutation(alias: Alias, path: string, headers: Headers, payload: object) {
    return app.inject({ method: "POST", url: alias + "/" + path, headers, payload });
  }

  async function issuePat(alias: Alias, actor: Login, input: { label: string; scope?: "read" | "write"; ttlMs?: number }) {
    const response = await mutation(alias, "personalAccessToken.create", writeHeaders(actor), input);
    const issued = data<PatData>(response);
    expect(remember(issued.token)).toMatch(/^dsk_[a-zA-Z0-9_-]+$/);
    expect(issued.pat).toMatchObject({ label: input.label.trim(), scope: input.scope ?? "read", tokenPrefix: issued.token.slice(0, 12) });
    expect(response.body).not.toContain("tokenHash");
    return issued;
  }

  async function seedOwnedResources(alias: Alias) {
    const [repoA, repoB] = await db.insert(repositories).values(
      ["private-a", "private-b"].map((name, index) => ({
        name, owner: "slice3a", fullName: "slice3a/" + name, url: "https://github.com/slice3a/" + name,
        githubRepositoryId: String(830010 + index),
      })),
    ).returning();
    for (const [login, repo] of [[a, repoA], [b, repoB]] as const) {
      await db.insert(userWatchedRepositories).values({
        repoId: repo.id, repoFullName: repo.fullName, userId: login.user.id, notes: repo.name,
      });
      data(await mutation(alias, "groups.create", writeHeaders(login), { name: repo.name }));
      const executionId = "execution-" + repo.name;
      const report = workflowReport(executionId);
      await db.insert(workflowExecutions).values({
        executionId, userId: login.user.id, workflowId: "synthetic", workflowType: "quick_assessment",
        status: "completed", startedAt: now(), completedAt: now(), result: {},
      });
      await db.insert(workflowReports).values({
        reportId: report.reportId, executionId, userId: login.user.id, reportType: "quick_assessment",
        repoFullName: repo.fullName, reportData: report, summary: report.executiveSummary.overview, createdAt: now(),
      });
    }
    return { repoA, repoB };
  }

  it.each(aliases)("%s serves anonymous health with stale credentials without accessing the database", async (alias) => {
    const pat = await issuePat(alias, a, { label: "revoke before health check" });
    expect(data(await mutation(alias, "personalAccessToken.revoke", writeHeaders(a), { tokenId: pat.pat.id })))
      .toMatchObject({ revoked: true });
    const logout = await app.inject({ method: "POST", url: logoutPath, headers: writeHeaders(a) });
    expect(logout.statusCode).toBe(200);
    ms += DEFAULT_SESSION_ABSOLUTE_TTL_MS;

    for (const headers of [readHeaders(a), readHeaders(b), bearer(pat.token)]) {
      const before = queries.length;
      expect(data(await query(alias, "health", headers))).toEqual({ status: "ok", timestamp: expect.any(String) });
      expect(queries.slice(before)).toEqual([]);
    }
  });

  it.each(aliases)("%s restricts invitation management to Web admins and audits operator bootstrap", async (alias) => {
    for (const url of ["/api/admin/bootstrap", "/api/auth/admin/bootstrap", alias + "/admin.bootstrap"]) {
      const response = await app.inject({ method: "POST", url, headers: writeHeaders(a), payload: { targetUserId: a.user.id } });
      expect([403, 404]).toContain(response.statusCode);
    }
    expectTrpcError(await query(alias, "admin.users.list"), 401, "UNAUTHORIZED");
    expectTrpcError(await mutation(alias, "invite.create", writeHeaders(a), {}), 403, "FORBIDDEN");

    await bootstrap();
    expect(await auditByAction("admin.bootstrap")).toEqual([expect.objectContaining({
      actorKind: "system", targetType: "user", targetId: String(a.user.id), outcome: "success",
      metadata: { actorLabel: "ops-cli", previousRole: "member", revokedSessions: 1 },
    })]);
    for (const path of ["getRepositories", ...adminQueries]) {
      expectTrpcError(await query(alias, path, readHeaders(a)), 401, "UNAUTHORIZED");
    }
    expectTrpcError(await mutation(alias, "invite.create", writeHeaders(a), {}), 401, "UNAUTHORIZED");
    a = loginFrom(await oauth("a"));
    expect(a.user.role).toBe("admin");
    expectTrpcError(await mutation(alias, "invite.create", writeHeaders(a), { ttlMs: 1 }), 400, "BAD_REQUEST");
    expectTrpcError(await mutation(alias, "invite.revoke", writeHeaders(a), { invitationId: 2147483647 }), 404, "NOT_FOUND");

    const issued = data<IssuedInvitation>(await mutation(alias, "invite.create", writeHeaders(a), { ttlMs: 60_000 }));
    remember(issued.token);
    expect(issued).toEqual({
      invitation: {
        id: expect.any(Number), createdByUserId: a.user.id, boundGithubUserId: null, consumedByUserId: null,
        expiresAt: new Date(ms + 60_000).toISOString(), createdAt: now().toISOString(), consumedAt: null, revokedAt: null,
      },
      token: expect.any(String),
    });
    const list = await query(alias, "invite.list", readHeaders(a), { limit: 1, offset: 0 });
    expect(data(list)).toEqual([issued.invitation]);
    expect(list.body).not.toContain(issued.token);
    const revoked = await mutation(alias, "invite.revoke", writeHeaders(a), { invitationId: issued.invitation.id });
    expect(data(revoked)).toEqual({ ...issued.invitation, revokedAt: now().toISOString() });
    const deniedSignup = await oauth("newcomer", issued.token);
    expect(deniedSignup.statusCode).toBe(403);
    expect(deniedSignup.json()).toEqual({ error: "INVITE_REVOKED" });
    for (const action of ["invite.create", "invite.revoke"]) {
      expect(await auditByAction(action)).toEqual([expect.objectContaining({
        actorKind: "admin", actorUserId: a.user.id, outcome: "success", targetId: String(issued.invitation.id),
      })]);
    }

    for (const path of adminQueries) {
      expectTrpcError(await query(alias, path, { ...readHeaders(b), "x-role": "admin" }, { role: "admin" }), 403, "FORBIDDEN");
    }
    for (const [path, input] of adminMutations) {
      expectTrpcError(await mutation(alias, path, writeHeaders(b), { ...input, role: "admin" }), 403, "FORBIDDEN");
    }
    const before = queries.length;
    expectTrpcError(await mutation(alias, "groups.create,admin.users.disable", writeHeaders(b), [
      { name: "must not run" }, { targetUserId: a.user.id, role: "admin" },
    ]), 403, "FORBIDDEN");
    expect(queries.slice(before)).toEqual([expect.stringContaining('from "sessions"')]);
    expectTrpcError(await query(alias, "groups.getAll,admin.users.list", readHeaders(b)), 403, "FORBIDDEN");
    expect(await auditByAction("admin.user.disable")).toEqual([]);
  });

  it.each(aliases)("%s enforces PAT scope and ownership across tRPC and direct HTTP routes", async (alias) => {
    await bootstrap();
    a = loginFrom(await oauth("a"));
    const { repoA, repoB } = await seedOwnedResources(alias);
    const adminPat = await issuePat(alias, a, { label: "admin write", scope: "write" });
    const read = await issuePat(alias, b, { label: "  read test  " });
    const write = await issuePat(alias, b, { label: "write test", scope: "write" });
    expectTrpcError(await mutation(alias, "personalAccessToken.create", writeHeaders(b), { label: "bad ttl", ttlMs: 1 }),
      400, "BAD_REQUEST");
    const list = await query(alias, "personalAccessToken.list", readHeaders(b));
    expect(data(list)).toEqual([
      expect.objectContaining({ id: write.pat.id, scope: "write", lastUsedAt: null }),
      expect.objectContaining({ id: read.pat.id, scope: "read", lastUsedAt: null }),
    ]);
    expect(list.body).not.toMatch(/"token"|"tokenHash"/);
    const patCreates = await auditByAction("pat.create");
    expect(patCreates).toHaveLength(3);
    expect(patCreates).toContainEqual(expect.objectContaining({
      targetId: String(read.pat.id), actorUserId: b.user.id, actorKind: "user", outcome: "success",
    }));

    for (const issued of [read, write]) {
      const headers = bearer(issued.token);
      const me = await get(mePath, headers);
      expect(me.statusCode).toBe(200);
      expect(me.json()).toEqual({ authenticated: true, user: b.user });
      const lastUsed = async () => (await db.select().from(personalAccessTokens)
        .where(eq(personalAccessTokens.id, issued.pat.id)))[0].lastUsedAt;
      expect(await lastUsed()).toBeNull();
      ms += 1000;
      expect(data(await query(alias, "getRepositories", headers))).toEqual([
        expect.objectContaining({ id: repoB.id, fullName: repoB.fullName, note: repoB.name }),
      ]);
      expect(await lastUsed()).toEqual(now());
      ms += 1000;
      expect((await get(mePath, headers)).statusCode).toBe(200);
      expect(await lastUsed()).toEqual(new Date(ms - 1000));
      expect(data(await query(alias, "groups.getAll", headers))).toEqual([expect.objectContaining({ name: repoB.name })]);
      expectTrpcError(await query(alias, "getRepository", headers, { id: repoA.id }), 404, "NOT_FOUND");
      const ownExecution = "execution-" + repoB.name;
      const foreignExecution = "execution-" + repoA.name;
      ms += 1000;
      const status = await get("/api/workflow/status/" + ownExecution, headers);
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({ executionId: ownExecution, status: "completed", hasReport: true });
      expect(await lastUsed()).toEqual(now());
      ms += 1000;
      const report = await get("/api/reports/" + ownExecution, headers);
      expect(report.statusCode).toBe(200);
      expect(report.json()).toEqual(workflowReport(ownExecution));
      expect(await lastUsed()).toEqual(now());
      for (const prefix of ["/api/workflow/status/", "/api/reports/"]) {
        expect((await get(prefix + foreignExecution, headers)).statusCode).toBe(404);
      }
      expect((await get(mePath + "?userId=" + a.user.id, headers)).statusCode).toBe(403);
      expect((await get(mePath, { ...headers, "x-user-id": String(a.user.id) })).statusCode).toBe(403);
    }

    const beforeDenied = queries.length;
    expectTrpcError(await mutation(alias, "updateRepoNote,groups.create", bearer(read.token), [
      { repoId: repoB.id, note: "forbidden" }, { name: "forbidden group" },
    ]), 403, "FORBIDDEN");
    expect(queries.slice(beforeDenied)).toEqual([
      expect.stringContaining('from "personal_access_tokens"'),
      expect.stringMatching(/^insert into "audit_events"/i),
    ]);
    expect(await auditByAction("pat.scope_denied")).toEqual([expect.objectContaining({
      targetId: String(read.pat.id), actorUserId: b.user.id, actorKind: "user", outcome: "denied",
      metadata: { reason: "write_scope_required", method: "POST", path: alias + "/updateRepoNote,groups.create" },
    })]);
    expect(data(await mutation(alias, "updateRepoNote", bearer(write.token), { repoId: repoB.id, note: "by write PAT" })))
      .toEqual({ success: true });
    expect(data(await mutation(alias, "groups.create", bearer(write.token), { name: "by write PAT" })))
      .toMatchObject({ name: "by write PAT" });
    expectTrpcError(await mutation(alias, "updateRepoNote", bearer(write.token), { repoId: repoA.id, note: "foreign" }),
      404, "NOT_FOUND");
    expect(data(await query(alias, "getRepositories", bearer(write.token)))).toEqual([
      expect.objectContaining({ id: repoB.id, note: "by write PAT" }),
    ]);

    const beforeSessionOnlyBatch = queries.length;
    expectTrpcError(await mutation(alias, "groups.create,personalAccessToken.create", bearer(write.token), [
      { name: "must not run" }, { label: "must not create" },
    ]), 403, "FORBIDDEN");
    expect(queries.slice(beforeSessionOnlyBatch)).toEqual([
      expect.stringContaining('from "personal_access_tokens"'),
      expect.stringMatching(/^insert into "audit_events"/i),
    ]);

    const sessionOnlyQueries = [...adminQueries, "personalAccessToken.list"];
    const sessionOnlyMutations = [
      ...adminMutations,
      ["personalAccessToken.create", { label: "must not create" }],
      ["personalAccessToken.revoke", { tokenId: write.pat.id }],
      ["personalAccessToken.rotate", { tokenId: write.pat.id }],
    ] as const;
    for (const issued of [read, write, adminPat]) {
      const headers = bearer(issued.token);
      const before = (await auditByAction("pat.scope_denied")).length;
      for (const path of sessionOnlyQueries) {
        expectTrpcError(await query(alias, path, headers), 403, "FORBIDDEN");
      }
      for (const [path, input] of sessionOnlyMutations) {
        expectTrpcError(await mutation(alias, path, headers, input), 403, "FORBIDDEN");
      }
      const logout = await app.inject({ method: "POST", url: logoutPath, headers });
      expect(logout.statusCode).toBe(403);
      expect(logout.json()).toEqual({ error: "SESSION_REQUIRED" });
      const events = await auditByAction("pat.scope_denied");
      expect(events).toHaveLength(before + sessionOnlyQueries.length + sessionOnlyMutations.length + 1);
      expect(events).toContainEqual(expect.objectContaining({
        targetId: String(issued.pat.id), actorKind: issued === adminPat ? "admin" : "user",
        metadata: { reason: "session_required", method: "POST", path: logoutPath },
      }));
    }

    const beforeMixed = queries.length;
    const mixed = { ...writeHeaders(b), ...bearer(write.token) };
    for (const url of [mePath, alias + "/getRepositories", "/api/workflow/status/execution-private-b", "/api/reports/execution-private-b"]) {
      expect((await get(url, mixed)).statusCode).toBe(401);
    }
    expectTrpcError(await mutation(alias, "updateRepoNote", mixed, { repoId: repoB.id, note: "forbidden" }), 401, "UNAUTHORIZED");
    expect(queries.slice(beforeMixed)).toEqual([]);

    const unknown = remember(generatePersonalAccessToken().token);
    const expiring = await issuePat(alias, b, { label: "expiring", ttlMs: 60_000 });
    ms += 60_000;
    expect((await get(mePath + "?ignored=" + encodeURIComponent(unknown), bearer(unknown))).statusCode).toBe(401);
    expect((await get("/api/workflow/status/execution-private-b", bearer(expiring.token))).statusCode).toBe(401);
    expect((await get("/api/reports/execution-private-b", bearer(unknown))).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: logoutPath, headers: bearer(expiring.token) })).statusCode).toBe(401);
    const failures = await auditByAction("pat.auth_failed");
    expect(failures).toHaveLength(4);
    expect(failures).toContainEqual(expect.objectContaining({
      actorKind: "anonymous", outcome: "failed", targetId: unknown.slice(0, 12),
      metadata: { tokenPrefix: unknown.slice(0, 12), method: "GET", path: mePath },
    }));
    expect(failures).toContainEqual(expect.objectContaining({ outcome: "failed", targetId: expiring.pat.tokenPrefix }));
  });

  it.each(aliases)("%s revokes owner PATs and carries the newly rotated Web session across a batch", async (alias) => {
    const read = await issuePat(alias, b, { label: "revoke me" });
    const write = await issuePat(alias, b, { label: "rotate me", scope: "write" });
    const otherWrite = await issuePat(alias, b, { label: "second rotation", scope: "write" });
    const otherRead = await issuePat(alias, b, { label: "third rotation" });
    const foreign = await issuePat(alias, a, { label: "foreign PAT" });
    expectTrpcError(await mutation(alias, "personalAccessToken.revoke", writeHeaders(b), { tokenId: foreign.pat.id }),
      404, "NOT_FOUND");
    const revoked = await mutation(alias, "personalAccessToken.revoke", writeHeaders(b), { tokenId: read.pat.id });
    expect(data(revoked)).toMatchObject({ pat: { id: read.pat.id, revokedAt: now().toISOString() }, revoked: true });
    expect(revoked.body).not.toMatch(/"token"|"tokenHash"/);
    expectTrpcError(await query(alias, "getRepositories", bearer(read.token)), 401, "UNAUTHORIZED");
    expect(await auditByAction("pat.auth_failed")).toContainEqual(expect.objectContaining({ targetId: read.pat.tokenPrefix }));
    expectTrpcError(await mutation(alias, "personalAccessToken.rotate", writeHeaders(b), { tokenId: read.pat.id }),
      409, "CONFLICT");

    ms += 1000;
    const response = await mutation(alias, "personalAccessToken.rotate", writeHeaders(b), { tokenId: write.pat.id });
    const rotated = data<Rotation>(response);
    expect(rotated).toMatchObject({ pat: { rotatedFromId: write.pat.id, scope: "write" }, sessionRotated: true });
    remember(rotated.token);
    remember(rotated.csrfToken);
    expect(response.body).not.toMatch(/"sessionToken"|"tokenHash"/);
    expect(cookieLines(response)).toHaveLength(2);
    const sessionLine = cookieLine(response, "devscope_session");
    const csrfLine = cookieLine(response, "devscope_csrf");
    for (const line of [sessionLine, csrfLine]) {
      expect(line.split("; ")).toEqual(expect.arrayContaining(["Path=/", "SameSite=Lax", "Secure", "Max-Age=2592000"]));
    }
    expect(sessionLine).toContain("HttpOnly");
    expect(csrfLine).not.toContain("HttpOnly");
    expect(csrfLine.split(";")[0]).toBe("devscope_csrf=" + rotated.csrfToken);
    const refreshed = { ...b, cookie: sessionCookieFrom(response), csrfToken: rotated.csrfToken };
    expect((await get(mePath, readHeaders(b))).statusCode).toBe(401);
    expect((await get(mePath, readHeaders(refreshed))).statusCode).toBe(200);
    expectTrpcError(await query(alias, "getRepositories", bearer(write.token)), 401, "UNAUTHORIZED");
    expect(data(await query(alias, "getRepositories", bearer(rotated.token)))).toEqual([]);
    expectTrpcError(await mutation(alias, "groups.create", writeHeaders({ ...refreshed, csrfToken: b.csrfToken }),
      { name: "old CSRF" }), 403, "FORBIDDEN");
    expect(data(await mutation(alias, "groups.create", writeHeaders(refreshed), { name: "rotated session" })))
      .toMatchObject({ name: "rotated session" });

    ms += 1000;
    const batch = await mutation(alias, "personalAccessToken.rotate,personalAccessToken.rotate", writeHeaders(refreshed), [
      { tokenId: otherWrite.pat.id }, { tokenId: otherRead.pat.id },
    ]);
    expect(batch.statusCode, batch.body).toBe(200);
    expect(batch.body).not.toMatch(/"sessionToken"|"tokenHash"/);
    const [first, second] = batch.json<Array<{ result: { data: Rotation } }>>().map((item) => item.result.data);
    for (const item of [first, second]) {
      expect(item.sessionRotated).toBe(true);
      remember(item.token);
      remember(item.csrfToken);
    }
    expect(cookieLines(batch)).toHaveLength(2);
    expect(cookieLine(batch, "devscope_csrf").split(";")[0]).toBe("devscope_csrf=" + second.csrfToken);
    const final = { ...b, cookie: sessionCookieFrom(batch), csrfToken: second.csrfToken };
    expect((await get(mePath, readHeaders(refreshed))).statusCode).toBe(401);
    expect(data(await mutation(alias, "groups.create", writeHeaders(final), { name: "final session" })))
      .toMatchObject({ name: "final session" });
    const webSessions = await db.select().from(sessions).where(eq(sessions.userId, b.user.id));
    expect(webSessions).toHaveLength(4);
    const active = webSessions.filter((session) => session.revokedAt === null);
    expect(active).toHaveLength(1);
    expect(active[0].csrfTokenHash).toBe(hashSecretToken(second.csrfToken, pepper));
    expect(await auditByAction("pat.rotate")).toHaveLength(3);
  });

  it.each(aliases)("%s lists safe user metadata and disables every session and PAT for the target", async (alias) => {
    ms += 1000;
    await bootstrap();
    a = loginFrom(await oauth("a"));
    const spareLogin = loginFrom(await oauth("b"));
    const patRead = await issuePat(alias, b, { label: "read until disabled" });
    const patWrite = await issuePat(alias, b, { label: "write until disabled", scope: "write" });
    const list = await query(alias, "admin.users.list", readHeaders(a));
    expect(data(list)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: a.user.id, name: a.user.name, role: "admin", accountStatus: "active",
        createdAt: new Date(baseTime).toISOString(), updatedAt: now().toISOString(),
      }),
      expect.objectContaining({
        id: b.user.id, name: b.user.name, role: "member", accountStatus: "active",
        createdAt: new Date(baseTime).toISOString(), updatedAt: new Date(baseTime).toISOString(),
      }),
    ]));
    expect(list.body).not.toMatch(/email|hash|@example\.invalid/i);
    expectTrpcError(await mutation(alias, "admin.users.disable", writeHeaders(a), { targetUserId: a.user.id }),
      400, "BAD_REQUEST");
    expectTrpcError(await mutation(alias, "admin.users.disable", writeHeaders(a), { targetUserId: 2147483647 }),
      404, "NOT_FOUND");
    expectTrpcError(await mutation(alias, "admin.users.disable", writeHeaders(a), { userId: b.user.id }),
      403, "FORBIDDEN");

    const disabled = await mutation(alias, "admin.users.disable", writeHeaders(a), { targetUserId: b.user.id });
    expect(data(disabled)).toEqual({
      user: { id: b.user.id, name: b.user.name, role: "member", accountStatus: "disabled" },
      revokedSessions: 2, revokedPats: 2, revokedGitHubCredentials: 0, cancelledJobs: 0,
    });
    for (const headers of [readHeaders(b), readHeaders(spareLogin), bearer(patRead.token), bearer(patWrite.token)]) {
      expect((await get(mePath, headers)).statusCode).toBe(401);
      expectTrpcError(await query(alias, "getRepositories", headers), 401, "UNAUTHORIZED");
    }
    const login = await oauth("b");
    expect(login.statusCode).toBe(403);
    expect(login.json()).toEqual({ error: "ACCOUNT_INACTIVE" });
    expect(await auditByAction("admin.user.disable")).toEqual([expect.objectContaining({
      actorUserId: a.user.id, actorKind: "admin", targetId: String(b.user.id), outcome: "success",
      metadata: { previousStatus: "active", revokedSessions: 2, revokedPats: 2, revokedGitHubCredentials: 0, cancelledJobs: 0 },
    })]);
  });
});
