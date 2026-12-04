import fs from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computePkceChallengeS256,
  createInvitation,
  externalResourceContents,
  externalResources,
  getReportsDir,
  groupMembers,
  HEALTH_ANALYSIS_JOB,
  jobs,
  radarCandidates,
  releases,
  repoRelationships,
  repositories,
  saveGitHubTrendingSnapshot,
  sessions,
  userJobPrincipalKey,
  userWatchedRepositories,
  workflowExecutions,
  workflowReports,
  type Db,
} from "@devscope/db";
import type { CompetitiveAnalysisReport } from "@devscope/shared";
import { eq, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance, FastifyReply, FastifyRequest, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubOAuthProvider } from "./auth-routes";
import { appRouter } from "./router";

vi.mock("./env", () => { throw new Error("Integration must not load legacy .env files"); });
vi.mock("./scheduler", () => { throw new Error("Integration must not import the scheduler"); });

const connectionString = process.env.TEST_DATABASE_URL;
const origin = "https://devscope.test";
const callbackUrl = origin + "/api/auth/oauth/callback";
const pepper = "synthetic-slice2-integration-pepper";
const baseTime = Date.parse("2026-12-04T00:00:00.000Z");
const aliases = ["/trpc", "/api/trpc"] as const;
const viewers = {
  a: { id: 820001, login: "slice2-a", name: "Synthetic A" },
  b: { id: 820002, login: "slice2-b", name: "Synthetic B", email: "b@example.invalid" },
};
type Alias = typeof aliases[number];
type Account = keyof typeof viewers;
type Login = { user: { id: number; role: "member"; name: string }; cookie: string; csrfToken: string };

function cookiePair(response: LightMyRequestResponse, name: string) {
  const cookies = response.headers["set-cookie"];
  const lines = typeof cookies === "string" ? [cookies] : cookies ?? [];
  const line = lines.find((value) => value.startsWith(name + "="));
  expect(line, name).toBeDefined();
  return line!.split(";")[0];
}

function data(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json().result.data;
}

function notFound(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(404);
  expect(response.json()).toMatchObject({
    error: { message: "Resource not found", data: { code: "NOT_FOUND" } },
  });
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

describe.skipIf(!connectionString)("invite beta slice 2 over real Fastify and PostgreSQL", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let buildApiApp: typeof import("./app").buildApiApp;
  let a: Login;
  let b: Login;
  let ms: number;
  const queries: string[] = [];
  const now = () => new Date(ms);
  const fetchSpy = vi.fn(async () => { throw new Error("Unexpected fetch in isolated API tests"); });
  const unexpectedSocket = vi.fn(() => { throw new Error("Unexpected network connection in isolated API tests"); });
  const challenges = new Map<Account, string>();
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
    challenges.clear();
    vi.clearAllMocks();
    app = buildApiApp({
      mode: "invite-beta", db, origin, sessionPepper: pepper, oauthCallbackUrl: callbackUrl, oauthProvider: provider, now,
    });
    a = await login("a");
    b = await login("b");
    expect(a.cookie).not.toBe(b.cookie);
    expect(a.user.id).not.toBe(b.user.id);
  });

  afterEach(async () => {
    await app?.close();
    try {
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(unexpectedSocket).not.toHaveBeenCalled();
    } finally {
      if (db) {
        await db.execute(sql`TRUNCATE users, repositories, invitations, oauth_states, github_trending_snapshots CASCADE`);
      }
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

  async function login(account: Account): Promise<Login> {
    const invite = await createInvitation(db, { pepper, now: now() });
    const start = await app.inject({
      method: "POST", url: "/api/auth/oauth/start", headers: { origin }, payload: { inviteToken: invite.token },
    });
    expect(start.statusCode, start.body).toBe(200);
    const { authorizeUrl, state } = start.json<{ authorizeUrl: string; state: string }>();
    const params = new URL(authorizeUrl).searchParams;
    expect(params.get("code_challenge_method")).toBe("S256");
    challenges.set(account, params.get("code_challenge")!);
    const response = await app.inject({
      url: "/api/auth/oauth/callback?" + new URLSearchParams({ state, code: account }),
      headers: { cookie: cookiePair(start, "devscope_oauth_bind") },
    });
    expect(response.statusCode, response.body).toBe(200);
    const { user, csrfToken } = response.json<{ user: Login["user"]; csrfToken: string }>();
    return { user, csrfToken, cookie: cookiePair(response, "devscope_session") };
  }

  const writeHeaders = (actor: Login) => ({ origin, cookie: actor.cookie, "x-csrf-token": actor.csrfToken });
  const direct = (url: string, actor?: Login) => app.inject({ url, headers: actor && { cookie: actor.cookie } });
  const logout = (actor: Login) => app.inject({ method: "POST", url: "/api/auth/logout", headers: writeHeaders(actor) });
  const expire = (actor: Login) => db.update(sessions)
    .set({ idleExpiresAt: now() }).where(eq(sessions.userId, actor.user.id));
  const sessionOf = async (actor: Login) => (await db.select().from(sessions)
    .where(eq(sessions.userId, actor.user.id)))[0];

  function query(alias: Alias, actor: Login | undefined, path: string, input?: unknown) {
    return direct(alias + "/" + path + (input === undefined ? "" : "?input=" + encodeURIComponent(JSON.stringify(input))), actor);
  }

  function mutation(alias: Alias, actor: Login, path: string, payload: object) {
    return app.inject({ method: "POST", url: alias + "/" + path, headers: writeHeaders(actor), payload });
  }

  async function seedRepositories() {
    const [shared, onlyA, onlyB] = await db.insert(repositories).values(
      ["shared", "only-a", "only-b"].map((name, index) => ({
        name, owner: "slice2", fullName: "slice2/" + name,
        url: "https://github.com/slice2/" + name,
        githubRepositoryId: String(820010 + index),
      })),
    ).returning();
    await db.insert(userWatchedRepositories).values([
      { repoId: shared.id, repoFullName: shared.fullName, userId: a.user.id, notes: "shared A" },
      { repoId: onlyA.id, repoFullName: onlyA.fullName, userId: a.user.id, notes: "private A" },
      { repoId: shared.id, repoFullName: shared.fullName, userId: b.user.id, notes: "shared B" },
      { repoId: onlyB.id, repoFullName: onlyB.fullName, userId: b.user.id, notes: "private B" },
    ]);
    return { shared, onlyA, onlyB };
  }

  async function createGroup(alias: Alias, actor: Login, name: string, parentId?: number) {
    return data(await mutation(alias, actor, "groups.create", { name, parentId })) as { id: number };
  }

  it("returns only the current identity and never extends an idle session on /me", async () => {
    const initial = await sessionOf(a);
    ms += 60_000;
    for (const actor of [a, b]) {
      const response = await direct("/api/auth/me", actor);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual({ authenticated: true, user: actor.user });
    }
    expect(await sessionOf(a)).toEqual(initial);
    const before = queries.length;
    expect((await app.inject({
      url: "/api/auth/me", headers: { cookie: a.cookie, "x-user-id": String(b.user.id) },
    })).statusCode).toBe(403);
    expect((await direct("/api/auth/me?userId=" + b.user.id, a)).statusCode).toBe(403);
    const wrongMethod = await app.inject({ method: "POST", url: "/api/auth/me", headers: writeHeaders(a) });
    expect(wrongMethod.statusCode).toBe(405);
    expect(wrongMethod.headers.allow).toBe("GET");
    expect(queries.slice(before)).toEqual([]);
    expect((await logout(a)).statusCode).toBe(200);
    await expire(b);
    for (const actor of [a, b, undefined]) {
      const response = await direct("/api/auth/me", actor);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "AUTHENTICATION_REQUIRED" });
    }
  });

  it.each(aliases)("%s confines repository reads, reconciliation, archiving and deletion to the owner", async (alias) => {
    const { shared, onlyA, onlyB } = await seedRepositories();
    const releaseId = 9007199254740993n;
    const release = {
      id: releaseId, repoId: shared.id, tagName: "v1", name: "Synthetic release", author: "fixture", createdAt: now(),
      url: shared.url, htmlUrl: shared.url, zipUrl: shared.url, tarUrl: shared.url, assets: [],
    };
    await db.insert(releases).values([release, { ...release, id: releaseId + 1n, repoId: onlyA.id }]);
    const groupA = await createGroup(alias, a, "private group A");
    const groupB = await createGroup(alias, b, "private group B");
    await db.insert(groupMembers).values([
      { groupId: groupA.id, repoId: shared.id },
      { groupId: groupB.id, repoId: shared.id },
      { groupId: groupA.id, repoId: onlyA.id },
    ]);
    const [, , edgeB] = await db.insert(repoRelationships).values([
      { userId: a.user.id, sourceRepoId: shared.id, targetRepoId: onlyA.id, edgeType: "similarity" },
      { userId: a.user.id, sourceRepoId: onlyA.id, targetRepoId: shared.id, edgeType: "dependency" },
      { userId: b.user.id, sourceRepoId: onlyB.id, targetRepoId: shared.id, edgeType: "similarity" },
    ]).returning();
    for (const [actor, own, foreign] of [[a, onlyA, onlyB], [b, onlyB, onlyA]] as const) {
      expect(data(await query(alias, actor, "getRepository", { id: own.id }))).toMatchObject({ id: own.id });
      expect(data(await query(alias, actor, "getRepository", { id: shared.id }))).toMatchObject({
        id: shared.id, note: actor === a ? "shared A" : "shared B",
      });
      expect(data(await query(alias, actor, "getReleases", { repoId: shared.id }))).toMatchObject([{ id: String(releaseId) }]);
      expect(data(await query(alias, actor, "getEmbeddingStatus", { repoId: own.id }))).toMatchObject({ repoId: own.id });
      for (const [path, input] of [
        ["getRepository", { id: foreign.id }],
        ["getReleases", { repoId: foreign.id }],
        ["getEmbeddingStatus", { repoId: foreign.id }],
        ["getRepositoryDeleteImpact", { repoId: foreign.id }],
      ] as const) {
        notFound(await query(alias, actor, path, input));
      }
      for (const path of ["archiveRepository", "unarchiveRepository", "deleteRepository", "syncEmbeddingStatus", "updateRepoNote"]) {
        notFound(await mutation(alias, actor, path, { repoId: foreign.id, confirm: true, note: "must not persist" }));
      }
    }
    const watches = () => db.select().from(userWatchedRepositories).orderBy(userWatchedRepositories.id);
    expect((await watches()).map(({ isArchived, notes }) => [isArchived, notes]))
      .toEqual([[false, "shared A"], [false, "private A"], [false, "shared B"], [false, "private B"]]);
    expect(data(await mutation(alias, a, "syncEmbeddingStatus", { repoId: onlyA.id })))
      .toMatchObject({ total: 1, results: [{ repoId: onlyA.id }] });
    const impact = data(await query(alias, a, "getRepositoryDeleteImpact", { repoId: shared.id }));
    expect(impact).toEqual({
      repoId: shared.id, groupMemberships: 1, chunks: 0, releases: 1, hackernewsItems: 0,
      relationships: 2, technologyStacks: 0, otherWatchers: 1,
    });
    expect(data(await query(alias, b, "getRepositoryDeleteImpact", { repoId: shared.id })))
      .toMatchObject({ relationships: 1 });
    expect((await mutation(alias, a, "deleteRepository", { repoId: shared.id })).statusCode).toBe(400);
    expect(await watches()).toHaveLength(4);

    expect(data(await mutation(alias, a, "archiveRepository", { repoId: shared.id }))).toMatchObject({ isArchived: true });
    notFound(await query(alias, a, "getRepository", { id: shared.id }));
    expect(data(await query(alias, b, "getRepository", { id: shared.id }))).toMatchObject({ note: "shared B" });
    expect(data(await mutation(alias, a, "unarchiveRepository", { repoId: shared.id }))).toMatchObject({ isArchived: false });
    expect(data(await query(alias, a, "getRepository", { id: shared.id }))).toMatchObject({ note: "shared A" });

    expect(data(await mutation(alias, a, "deleteRepository", { repoId: shared.id, confirm: true })))
      .toMatchObject({ repositoryDeleted: false });
    const sharedWatches = (await watches()).filter((row) => row.repoId === shared.id);
    expect(sharedWatches).toMatchObject([{ userId: b.user.id, notes: "shared B", isArchived: false }]);
    expect(await db.select().from(groupMembers).where(eq(groupMembers.repoId, shared.id)))
      .toMatchObject([{ groupId: groupB.id }]);
    expect(await db.select().from(repoRelationships).where(or(
      eq(repoRelationships.sourceRepoId, shared.id),
      eq(repoRelationships.targetRepoId, shared.id),
    ))).toEqual([edgeB]);
    expect(await db.select().from(repositories).where(eq(repositories.id, shared.id))).toHaveLength(1);

    expect(data(await mutation(alias, a, "deleteRepository", { repoId: onlyA.id, confirm: true })))
      .toMatchObject({ repositoryDeleted: true });
    expect((await watches()).some((row) => row.repoId === onlyA.id)).toBe(false);
    expect(await db.select().from(repositories).where(eq(repositories.id, onlyA.id))).toEqual([]);
    expect(await db.select().from(groupMembers).where(eq(groupMembers.repoId, onlyA.id))).toEqual([]);
    expect(await db.select().from(releases).where(eq(releases.repoId, onlyA.id))).toEqual([]);
  });

  it.each(aliases)("%s isolates all group and membership procedures and dispatches nested batches", async (alias) => {
    const { shared, onlyA, onlyB } = await seedRepositories();
    const root = await createGroup(alias, a, "slice2 root A");
    const destination = await createGroup(alias, a, "slice2 destination A");
    const child = await createGroup(alias, a, "slice2 child A", root.id);
    const leaf = await createGroup(alias, a, "slice2 leaf A", root.id);
    const foreign = await createGroup(alias, b, "slice2 root B");
    const foreignChild = await createGroup(alias, b, "slice2 child B", foreign.id);

    expect(data(await mutation(alias, a, "groups.update", { groupId: child.id, name: "slice2 renamed A" })))
      .toMatchObject({ id: child.id, name: "slice2 renamed A" });
    expect((await mutation(alias, a, "groups.move", { groupId: root.id, parentId: child.id })).statusCode).toBe(400);
    expect((await mutation(alias, a, "groups.delete", { groupId: root.id, confirm: true })).statusCode).toBe(409);
    expect(data(await mutation(alias, a, "groups.reorder", { groupIds: [destination.id, root.id] })))
      .toEqual({ success: true });
    expect(data(await mutation(alias, a, "groups.reorderSiblings", { parentId: root.id, groupIds: [leaf.id, child.id] })))
      .toEqual({ success: true });
    for (const groupIds of [[child.id, child.id], [child.id], [foreignChild.id, child.id]]) {
      expect((await mutation(alias, a, "groups.reorderSiblings", { parentId: root.id, groupIds })).statusCode).toBe(400);
    }
    expect((await mutation(alias, a, "groups.reorder", { groupIds: [foreign.id, root.id] })).statusCode).toBe(400);
    expect(data(await query(alias, a, "groups.getTree"))).toMatchObject([
      { id: destination.id, children: [] },
      { id: root.id, children: [{ id: leaf.id }, { id: child.id }] },
    ]);
    expect(data(await query(alias, b, "groups.getTree"))).toMatchObject([
      { id: foreign.id, children: [{ id: foreignChild.id }] },
    ]);

    const readBatch = await query(alias, a, "groups.getAll,groupsQuery.searchGroups", [
      {}, { input: { query: "renamed" } },
    ]);
    expect(readBatch.statusCode, readBatch.body).toBe(200);
    expect(readBatch.json()).toMatchObject([
      { result: { data: expect.any(Array) } },
      { result: { data: [{ id: child.id, name: "slice2 renamed A" }] } },
    ]);
    const listedIds = readBatch.json()[0].result.data.map((group: { id: number }) => group.id);
    expect(listedIds).toEqual(expect.arrayContaining([root.id, destination.id, child.id, leaf.id]));
    expect(listedIds).toHaveLength(4);

    const writeBatch = await mutation(alias, a, "groupMembers.add,groupMembers.add?batch=1", [
      { json: { groupId: child.id, repoId: shared.id } },
      { input: { groupId: destination.id, repoId: shared.id } },
    ]);
    expect(writeBatch.statusCode, writeBatch.body).toBe(200);
    expect(writeBatch.json()).toMatchObject([
      { result: { data: { groupId: child.id, repoId: shared.id } } },
      { result: { data: { groupId: destination.id, repoId: shared.id } } },
    ]);
    expect(data(await mutation(alias, b, "groupMembers.add", { groupId: foreignChild.id, repoId: shared.id })))
      .toMatchObject({ groupId: foreignChild.id, repoId: shared.id });

    const groupMembersSnapshot = () => db.select().from(groupMembers).orderBy(groupMembers.id);
    const beforeRejects = await groupMembersSnapshot();
    const conflict = await mutation(alias, a, "groupMembers.move", {
      fromGroupId: child.id, toGroupId: destination.id, repoId: shared.id,
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { message: "Conflict", data: { code: "CONFLICT" } } });
    expect(await groupMembersSnapshot()).toEqual(beforeRejects);

    for (const [path, input] of [
      ["groups.getWithMembers", { groupId: foreignChild.id }],
      ["groups.getAggregateWithMembers", { groupId: foreign.id }],
    ] as const) {
      notFound(await query(alias, a, path, input));
    }
    notFound(await query(alias, b, "groups.getWithMembers", { groupId: child.id }));
    for (const [path, input] of [
      ["groups.create", { name: "Must not be created", parentId: foreign.id }],
      ["groups.update", { groupId: foreignChild.id, name: "Must not change" }],
      ["groups.delete", { groupId: foreignChild.id, confirm: true }],
      ["groups.move", { groupId: child.id, parentId: foreign.id }],
      ["groups.move", { groupId: foreignChild.id, parentId: root.id }],
      ["groups.reorderSiblings", { parentId: foreign.id, groupIds: [child.id] }],
      ["groupMembers.add", { groupId: foreignChild.id, repoId: shared.id }],
      ["groupMembers.add", { groupId: child.id, repoId: onlyB.id }],
      ["groupMembers.remove", { groupId: foreignChild.id, repoId: shared.id }],
      ["groupMembers.move", { fromGroupId: child.id, toGroupId: foreignChild.id, repoId: shared.id }],
      ["groupMembers.move", { fromGroupId: foreignChild.id, toGroupId: child.id, repoId: shared.id }],
      ["groupMembers.move", { fromGroupId: child.id, toGroupId: destination.id, repoId: onlyB.id }],
      ["groupMembers.reorder", { groupId: child.id, repoIds: [onlyB.id, shared.id] }],
      ["groupMembers.batchAdd", { groupId: child.id, repoIds: [onlyA.id, onlyB.id] }],
      ["groupMembers.batchAdd", { groupId: foreignChild.id, repoIds: [shared.id] }],
    ] as const) {
      notFound(await mutation(alias, a, path, input));
    }
    expect(await groupMembersSnapshot()).toEqual(beforeRejects);
    expect(data(await query(alias, b, "groups.getTree"))).toMatchObject([
      { id: foreign.id, children: [{ id: foreignChild.id, name: "slice2 child B" }] },
    ]);

    expect(data(await query(alias, a, "groupsQuery.getUngroupedRepos"))).toMatchObject([{ id: onlyA.id }]);
    expect(data(await query(alias, b, "groupsQuery.getUngroupedRepos"))).toMatchObject([{ id: onlyB.id }]);
    expect(data(await mutation(alias, b, "groupMembers.add", { groupId: foreignChild.id, repoId: onlyB.id })))
      .toMatchObject({ groupId: foreignChild.id, repoId: onlyB.id });
    expect(data(await query(alias, a, "groupsQuery.getRepoGroups", { repoId: onlyB.id }))).toEqual([]);
    const beforeRemove = await groupMembersSnapshot();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(data(await mutation(alias, a, "groupMembers.remove", { groupId: child.id, repoId: onlyB.id })))
        .toEqual({ success: true });
    }
    expect(await groupMembersSnapshot()).toEqual(beforeRemove);
    const beforeAdd = queries.length;
    expect(data(await mutation(alias, a, "groupMembers.batchAdd", {
      groupId: child.id, repoIds: [onlyA.id, onlyA.id, onlyA.id],
    })))
      .toEqual({ success: true });
    expect(queries.slice(beforeAdd).filter((sql) => /^insert into "group_members"/i.test(sql))).toHaveLength(1);
    expect(data(await mutation(alias, a, "groupMembers.reorder", {
      groupId: child.id, repoIds: [onlyA.id, shared.id],
    }))).toEqual({ success: true });
    expect(data(await query(alias, a, "groups.getWithMembers", { groupId: child.id }))).toMatchObject({
      id: child.id, members: [{ repoId: onlyA.id, orderIndex: 0 }, { repoId: shared.id, orderIndex: 1 }],
    });
    expect(data(await query(alias, a, "groups.getAggregateWithMembers", { groupId: root.id }))).toMatchObject({
      group: { id: root.id, directRepoCount: 0, aggregateRepoCount: 2 },
      members: [{ repoId: onlyA.id, memberships: [{ groupId: child.id, isDirect: false }] }, { repoId: shared.id }],
    });
    expect(data(await query(alias, a, "groupsQuery.getRepoGroups", { repoId: shared.id }))).toMatchObject(
      [{ id: destination.id }, { id: child.id }],
    );
    expect(data(await query(alias, b, "groupsQuery.getRepoGroups", { repoId: shared.id }))).toMatchObject(
      [{ id: foreignChild.id }],
    );
    expect(data(await mutation(alias, a, "groupMembers.move", {
      fromGroupId: child.id, toGroupId: destination.id, repoId: onlyA.id,
    }))).toMatchObject({ groupId: destination.id, repoId: onlyA.id });
    expect(data(await mutation(alias, a, "groupMembers.remove", { groupId: destination.id, repoId: onlyA.id })))
      .toEqual({ success: true });
    expect(await db.select().from(groupMembers).where(eq(groupMembers.repoId, onlyA.id))).toEqual([]);
    expect(data(await mutation(alias, a, "groups.move", { groupId: child.id, parentId: destination.id })))
      .toMatchObject({ id: child.id, parentId: destination.id });
    expect(data(await mutation(alias, a, "groups.delete", { groupId: leaf.id, confirm: true }))).toEqual({ success: true });
    notFound(await query(alias, a, "groups.getWithMembers", { groupId: leaf.id }));
  });

  it.each(aliases)("%s rejects oversized group batches and duplicate member ordering before database work", async (alias) => {
    const group = await createGroup(alias, a, "batch limits");
    const { onlyA } = await seedRepositories();
    const session = await sessionOf(a);
    const caller = appRouter.createCaller({
      db,
      req: {} as FastifyRequest,
      res: {} as FastifyReply,
      authMode: "invite-beta",
      principal: {
        kind: "user", userId: a.user.id, role: a.user.role, name: a.user.name,
        sessionId: session.id, csrfTokenHash: session.csrfTokenHash,
      },
    });
    const groupIds = Array<number>(201).fill(group.id);
    const repoIds = Array<number>(201).fill(onlyA.id);
    const groupOrder = { groupIds };
    const siblingOrder = { parentId: null, groupIds };
    const members = { groupId: group.id, repoIds };
    const duplicates = { groupId: group.id, repoIds: [onlyA.id, onlyA.id] };
    const limitMessage = "单次批量操作不能超过 200 项";
    const cases = [
      ["groups.reorder", groupOrder, () => caller.groups.reorder(groupOrder), limitMessage],
      ["groups.reorderSiblings", siblingOrder, () => caller.groups.reorderSiblings(siblingOrder), limitMessage],
      ["groupMembers.batchAdd", members, () => caller.groupMembers.batchAdd(members), limitMessage],
      ["groupMembers.reorder", members, () => caller.groupMembers.reorder(members), limitMessage],
      ["groupMembers.reorder", duplicates, () => caller.groupMembers.reorder(duplicates), "排序列表不能包含重复仓库"],
    ] as const;
    for (const [path, input, call, message] of cases) {
      const before = queries.length;
      const response = await mutation(alias, a, path, input);
      expect(response.statusCode, response.body).toBe(400);
      // HTTP authenticates the session before dispatching to the caller.
      expect(queries.slice(before)).toEqual([expect.stringMatching(/\bfrom "sessions"/i)]);
      const beforeCall = queries.length;
      await expect(call()).rejects.toMatchObject({ code: "BAD_REQUEST", message });
      expect(queries.slice(beforeCall)).toEqual([]);
    }
  });

  it.each(aliases)("%s scopes bookmarked URLs, content and external resource groups by owner", async (alias) => {
    const url = "https://example.invalid/article";
    const save = async (actor: Login, title: string) => {
      const response = data(await mutation(alias, actor, "externalResources.save", {
        url, resourceType: "article", title, notes: title,
      }));
      expect(response.created).toBe(true);
      return { resourceId: response.resource.id as number };
    };
    const resourceA = await save(a, "resource A");
    const resourceB = await save(b, "resource B");
    expect(resourceA).not.toEqual(resourceB);
    const groupA = { groupId: data(await mutation(alias, a, "externalResourceGroups.create", { name: "external A" })).id as number };
    const groupB = { groupId: data(await mutation(alias, b, "externalResourceGroups.create", { name: "external B" })).id as number };

    for (const [actor, own, foreign, ownGroup, foreignGroup, label] of [
      [a, resourceA, resourceB, groupA, groupB, "A"],
      [b, resourceB, resourceA, groupB, groupA, "B"],
    ] as const) {
      expect(data(await mutation(alias, actor, "externalResources.update", { ...own, isRead: true, notes: "note " + label })))
        .toMatchObject({ id: own.resourceId, isRead: true, notes: "note " + label });
      expect(data(await query(alias, actor, "externalResources.get", own)))
        .toMatchObject({ id: own.resourceId, title: "resource " + label, canonicalUrl: url });
      expect(data(await query(alias, actor, "externalResources.list")))
        .toMatchObject([{ id: own.resourceId, notes: "note " + label }]);
      expect(data(await mutation(alias, actor, "externalResources.enableContent", own)))
        .toMatchObject({ ingestionMode: "content", status: "not_requested" });
      notFound(await query(alias, actor, "externalResources.readContent", own));

      // Seed the completed extraction in PostgreSQL without starting a worker.
      const contentText = "private content " + label;
      await db.insert(externalResourceContents).values({
        ...own, userId: actor.user.id, contentType: "html", contentText, byteLength: Buffer.byteLength(contentText),
        contentHash: "synthetic-content-" + label, finalUrl: url, parserVersion: "fixture",
      });
      await db.update(externalResources).set({ contentStatus: "completed", contentFetchedAt: now() })
        .where(eq(externalResources.id, own.resourceId));
      expect(data(await query(alias, actor, "externalResources.getContentStatus", own)))
        .toMatchObject({ ...own, status: "completed" });
      expect(data(await query(alias, actor, "externalResources.readContent", own)))
        .toMatchObject({ text: contentText, finalUrl: url });
      expect((await mutation(alias, actor, "externalResources.enableContent", own)).statusCode).toBe(409);
      expect(data(await mutation(alias, actor, "externalResources.requestContent", own)))
        .toMatchObject({ ...own, status: "pending" });
      notFound(await mutation(alias, actor, "externalResources.requestContent", foreign));

      expect(data(await mutation(alias, actor, "externalResourceGroups.add", { ...ownGroup, ...own })))
        .toMatchObject({ ...ownGroup, ...own });
      expect(data(await query(alias, actor, "externalResourceGroups.list")))
        .toMatchObject([{ id: ownGroup.groupId, resourceCount: 1 }]);
      expect(data(await query(alias, actor, "externalResourceGroups.members", ownGroup)))
        .toMatchObject([{ ...ownGroup, ...own, resource: { notes: "note " + label } }]);

      for (const path of ["externalResources.get", "externalResources.getContentStatus", "externalResources.readContent"]) {
        notFound(await query(alias, actor, path, foreign));
      }
      notFound(await query(alias, actor, "externalResourceGroups.members", foreignGroup));
      for (const path of ["externalResources.update", "externalResources.remove", "externalResources.enableContent"]) {
        notFound(await mutation(alias, actor, path, { ...foreign, notes: "must not persist" }));
      }
      notFound(await mutation(alias, actor, "externalResourceGroups.add", { ...ownGroup, ...foreign }));
      for (const path of ["externalResourceGroups.add", "externalResourceGroups.remove"]) {
        notFound(await mutation(alias, actor, path, { ...foreignGroup, ...own }));
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(data(await mutation(alias, a, "externalResourceGroups.remove", { ...groupA, ...resourceB })))
        .toEqual({ success: true });
      expect(data(await mutation(alias, b, "externalResourceGroups.remove", { ...groupB, ...resourceA })))
        .toEqual({ success: true });
    }
    expect(data(await query(alias, a, "externalResourceGroups.members", groupA))).toMatchObject([{ ...resourceA }]);
    expect(data(await mutation(alias, a, "externalResourceGroups.remove", { ...groupA, ...resourceA })))
      .toEqual({ success: true });
    expect(data(await query(alias, a, "externalResourceGroups.members", groupA))).toEqual([]);
    expect(data(await mutation(alias, a, "externalResources.remove", resourceA))).toEqual({ success: true });
    expect(data(await query(alias, a, "externalResources.list"))).toEqual([]);
    expect(data(await query(alias, b, "externalResourceGroups.members", groupB)))
      .toMatchObject([{ ...resourceB, resource: { notes: "note B" } }]);
    expect(data(await query(alias, b, "externalResources.readContent", resourceB))).toMatchObject({ text: "private content B" });
    expect(data(await mutation(alias, b, "externalResources.remove", resourceB))).toEqual({ success: true });
  });

  it.each(aliases)("%s isolates graph nodes, edges and Radar while sharing the authenticated Trending snapshot", async (alias) => {
    const { shared, onlyA, onlyB } = await seedRepositories();
    await db.insert(repoRelationships).values([
      { userId: a.user.id, sourceRepoId: shared.id, targetRepoId: onlyA.id, edgeType: "similarity" },
      { userId: b.user.id, sourceRepoId: shared.id, targetRepoId: onlyB.id, edgeType: "dependency" },
      { userId: a.user.id, sourceRepoId: shared.id, targetRepoId: onlyB.id, edgeType: "similarity" },
      { userId: b.user.id, sourceRepoId: onlyB.id, targetRepoId: shared.id, edgeType: "similarity" },
    ]);
    await db.insert(radarCandidates).values([
      { userId: a.user.id, name: onlyA.name, fullName: onlyA.fullName, owner: onlyA.owner, url: onlyA.url,
        source: "fixture", evidence: { marker: "private A" } },
      { userId: b.user.id, name: onlyB.name, fullName: onlyB.fullName, owner: onlyB.owner, url: onlyB.url,
        source: "fixture", evidence: { marker: "private B" } },
    ]);
    await saveGitHubTrendingSnapshot(db, {
      period: "daily", language: "all", snapshotDate: "2026-12-04", sourceUrl: "https://github.com/trending", fetchedAt: now(),
      entries: [{ rank: 1, fullName: shared.fullName, url: shared.url, description: null,
        language: null, stars: 100, forks: 10, starsInPeriod: 5 }],
    });
    for (const path of ["graph.getRepoGraph", "discovery.getRadar", "discovery.getTrending"]) {
      const before = queries.length;
      expect((await query(alias, undefined, path)).statusCode).toBe(401);
      expect(queries.slice(before)).toEqual([]);
    }
    const graphA = data(await query(alias, a, "graph.getRepoGraph"));
    const graphB = data(await query(alias, b, "graph.getRepoGraph"));
    const nodeNames = (graph: { nodes: { kind: string; fullName: string }[] }) =>
      graph.nodes.filter(({ kind }) => kind === "repo").map(({ fullName }) => fullName).sort();
    expect(nodeNames(graphA)).toEqual([onlyA.fullName, shared.fullName]);
    expect(nodeNames(graphB)).toEqual([onlyB.fullName, shared.fullName]);
    expect(graphA.edges).toMatchObject([{ source: String(shared.id), target: String(onlyA.id), type: "similarity" }]);
    expect(graphB.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: String(shared.id), target: String(onlyB.id), type: "dependency" }),
      expect.objectContaining({ source: String(onlyB.id), target: String(shared.id), type: "similarity" }),
    ]));
    expect(graphB.edges).toHaveLength(2);
    expect(data(await query(alias, a, "discovery.getRadar"))).toMatchObject([{ fullName: onlyA.fullName, evidence: { marker: "private A" } }]);
    expect(data(await query(alias, b, "discovery.getRadar"))).toMatchObject([{ fullName: onlyB.fullName, evidence: { marker: "private B" } }]);
    const trending = data(await query(alias, a, "discovery.getTrending"));
    expect(trending).toMatchObject({ entries: [{ rank: 1, fullName: shared.fullName }] });
    expect(data(await query(alias, b, "discovery.getTrending"))).toEqual(trending);
  });

  it.each(aliases)("%s isolates reports and workflow reads across SSE, durable jobs, and file fallback", async (alias) => {
    const sseId = "sse-a";
    const sameOwnerJobId = "job-a";
    const conflictingJobId = "conflicting-job-a";
    const cacheId = "cached-a";
    const bExecutionId = "sse-b";
    const mismatchedOwnerId = "mismatched-report-owner";
    const brokenId = "malformed-report-a";
    const ids = [sseId, sameOwnerJobId, conflictingJobId, cacheId, bExecutionId, mismatchedOwnerId, brokenId];
    const repoFullName = "slice2/shared";
    await db.insert(workflowExecutions).values(ids.map((executionId) => ({
      executionId, userId: executionId === bExecutionId ? b.user.id : a.user.id, workflowId: "synthetic",
      workflowType: "quick_assessment", status: "completed" as const, startedAt: now(), completedAt: now(), result: {},
    })));
    await db.insert(jobs).values([
      {
        ownerUserId: b.user.id, principalKind: "user", principalKey: userJobPrincipalKey(b.user.id), source: "manual",
        payload: { executionId: sseId }, type: "fixture", idempotencyKey: sseId,
      },
      ...[
        { userId: a.user.id, executionId: sameOwnerJobId },
        { userId: a.user.id, executionId: conflictingJobId },
        { userId: b.user.id, executionId: conflictingJobId },
      ].map(({ userId, executionId }) => ({
        ownerUserId: userId, principalKind: "user" as const, principalKey: userJobPrincipalKey(userId), source: "manual" as const,
        payload: { executionId, repoFullName }, type: HEALTH_ANALYSIS_JOB, idempotencyKey: executionId,
      })),
    ]);
    const reportIds = [sseId, sameOwnerJobId, conflictingJobId, bExecutionId, mismatchedOwnerId, brokenId];
    await db.insert(workflowReports).values(reportIds.map((executionId, index) => {
      const report = workflowReport(executionId);
      return {
        reportId: report.reportId, executionId,
        userId: executionId === bExecutionId || executionId === mismatchedOwnerId ? b.user.id : a.user.id,
        reportType: "quick_assessment" as const,
        repoFullName: executionId === brokenId ? null : repoFullName,
        reportData: executionId === brokenId ? { private: "invalid report marker" } : report,
        summary: report.executiveSummary.overview, createdAt: new Date(ms + index * 1000),
      };
    }));
    const workflowUrl = (id: string) => "/api/workflow/status/" + id;
    const reportUrl = (id: string) => "/api/reports/" + id;
    const session = await sessionOf(a);
    ms += 60_000;

    for (const [id, owner, other] of [[sseId, a, b], [sameOwnerJobId, a, b], [bExecutionId, b, a]] as const) {
      const status = await direct(workflowUrl(id), owner);
      expect(status.statusCode, status.body).toBe(200);
      expect(status.json()).toMatchObject({ executionId: id, status: "completed", hasReport: true });
      const report = await direct(reportUrl(id), owner);
      expect(report.statusCode, report.body).toBe(200);
      expect(report.json()).toEqual(workflowReport(id));
      for (const path of [workflowUrl, reportUrl]) {
        expect((await direct(path(id), other)).statusCode).toBe(404);
        expect((await direct(path(id))).statusCode).toBe(401);
      }
      expect(data(await query(alias, owner, "getAnalysisStatus", { executionId: id })))
        .toMatchObject({ executionId: id, status: "completed" });
      notFound(await query(alias, other, "getAnalysisStatus", { executionId: id }));
      expect(data(await query(alias, owner, "getHealthReport", { executionId: id })))
        .toMatchObject({ reportData: workflowReport(id) });
      expect(data(await query(alias, other, "getHealthReport", { executionId: id }))).toBeNull();
    }
    expect((await sessionOf(a)).idleExpiresAt.getTime()).toBeGreaterThan(session.idleExpiresAt.getTime());
    expect((await sessionOf(a)).lastUsedAt).toEqual(now());
    expect(data(await query(alias, a, "getRepositoryHealthReports", { repoFullName }))).toMatchObject(
      [{ executionId: sameOwnerJobId }, { executionId: sseId }],
    );
    expect(data(await query(alias, b, "getRepositoryHealthReports", { repoFullName })))
      .toMatchObject([{ executionId: bExecutionId }]);
    expect((await query(alias, undefined, "getRepositoryHealthReports", { repoFullName })).statusCode).toBe(401);

    for (const actor of [a, b]) {
      for (const path of [workflowUrl, reportUrl]) {
        expect((await direct(path(conflictingJobId), actor)).statusCode).toBe(404);
      }
      notFound(await query(alias, actor, "getAnalysisStatus", { executionId: conflictingJobId }));
      expect(data(await query(alias, actor, "getHealthReport", { executionId: conflictingJobId }))).toBeNull();
    }
    expect((await direct(reportUrl(mismatchedOwnerId), b)).statusCode).toBe(404);
    expect(data(await query(alias, b, "getHealthReport", { executionId: mismatchedOwnerId }))).toBeNull();
    for (const path of [workflowUrl, reportUrl]) {
      const before = queries.length;
      expect((await direct(path("missing"), a)).statusCode).toBe(404);
      expect(queries.slice(before).filter((sql) => /\bfrom "jobs"/i.test(sql))).toEqual([]);
    }
    const malformedReport = await direct(reportUrl(brokenId), a);
    expect(malformedReport.statusCode).toBe(500);
    expect(malformedReport.json()).toEqual({ error: "INTERNAL_SERVER_ERROR" });

    const temp = await fs.mkdtemp(join(tmpdir(), "devscope-slice2-reports-"));
    const cachePath = join(getReportsDir(), cacheId, "report.json");
    const tempReport = join(temp, "report.json");
    const mismatchedCachePath = join(getReportsDir(), mismatchedOwnerId, "report.json");
    const tempMismatchedReport = join(temp, "mismatched-report.json");
    const cacheFiles = new Map([
      [cachePath, tempReport],
      [mismatchedCachePath, tempMismatchedReport],
    ]);
    const readFile = fs.readFile;
    const readCache = vi.spyOn(fs, "readFile").mockImplementation((file, options) =>
      readFile(typeof file === "string" ? cacheFiles.get(file) ?? file : file, options));
    try {
      await fs.writeFile(tempReport, JSON.stringify(workflowReport(cacheId)));
      await fs.writeFile(tempMismatchedReport, JSON.stringify(workflowReport(mismatchedOwnerId)));
      expect((await direct(reportUrl(mismatchedOwnerId), a)).statusCode).toBe(404);
      expect(readCache).not.toHaveBeenCalledWith(mismatchedCachePath, expect.anything());
      expect((await direct(reportUrl(cacheId), b)).statusCode).toBe(404);
      expect(readCache).not.toHaveBeenCalledWith(cachePath, expect.anything());
      const cached = await direct(reportUrl(cacheId), a);
      expect(cached.statusCode, cached.body).toBe(200);
      expect(cached.json()).toEqual(workflowReport(cacheId));
      expect(readCache).toHaveBeenCalledWith(cachePath, "utf-8");
      const before = queries.length;
      for (const path of [workflowUrl, reportUrl]) {
        expect((await direct(path("cached..a"), a)).statusCode).toBe(400);
        expect((await direct(path("..%2Fcached-a"), a)).statusCode).toBe(400);
      }
      expect(queries.slice(before)).toEqual([]);
    } finally {
      readCache.mockRestore();
      await fs.rm(temp, { recursive: true, force: true });
    }

    expect((await logout(a)).statusCode).toBe(200);
    await expire(b);
    for (const [id, actor] of [[sseId, a], [bExecutionId, b]] as const) {
      for (const path of [workflowUrl, reportUrl]) {
        const response = await direct(path(id), actor);
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "AUTHENTICATION_REQUIRED" });
      }
      expect((await query(alias, actor, "getAnalysisStatus", { executionId: id })).statusCode).toBe(401);
      expect((await query(alias, actor, "getHealthReport", { executionId: id })).statusCode).toBe(401);
    }
  });

  it.each(aliases)("%s rejects mixed batches with disabled procedures before any DB query", async (alias) => {
    const before = queries.length;
    for (const path of [
      "groups.getAll,greet",
      "health,greet",
      "groupMembers.add,greet",
    ]) {
      expect((await query(alias, a, path + "?batch=1")).statusCode).toBe(403);
      expect((await mutation(alias, a, path + "?batch=1", [{ json: {} }, { json: {} }])).statusCode).toBe(403);
    }
    expect(queries.slice(before)).toEqual([]);
  });
});
