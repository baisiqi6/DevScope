import { Socket } from "node:net";
import {
  auditEvents,
  bootstrapAdminUser,
  computePkceChallengeS256,
  createGithubDiscoveryJobPayload,
  createInvitation,
  decryptGitHubAccessToken,
  enqueueJob,
  externalResources,
  externalResourceSaves,
  GITHUB_DISCOVERY_JOB_KEY,
  GITHUB_DISCOVERY_SCHEDULED_JOB,
  GITHUB_TRENDING_SCHEDULED_JOB,
  GITHUB_TRENDING_SYNC_JOB_KEY,
  githubCredentials,
  GRAPH_REBUILD_JOB_KEY,
  jobs,
  PrivateRepositoryNotAllowedError,
  repoChunks,
  repositories,
  revokeUserGitHubCredential,
  saveSharedGitHubDiscoverySnapshot,
  SYSTEM_SCHEDULER_PRINCIPAL_KEY,
  users,
  userWatchedRepositories,
  workflowExecutions,
  type Db,
  type GitHubFollowingRepo,
  type GitHubCollector,
  type RunWorkflowResult,
} from "@devscope/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiApp } from "./app";
import type { GitHubOAuthProvider } from "./auth-routes";
import type { ExternalServicesOverrides } from "./context";

vi.mock("./env", () => { throw new Error("Integration must not load legacy .env files"); });
vi.mock("./scheduler", () => { throw new Error("Integration must not import the scheduler"); });

const connectionString = process.env.TEST_DATABASE_URL;
const origin = "https://devscope.test";
const callbackUrl = origin + "/api/auth/oauth/callback";
const pepper = "synthetic-slice3b-pepper";
const encryptionKey = Buffer.alloc(32, 61);
const baseTime = Date.parse("2026-12-04T00:00:00.000Z");
const vector = Array.from({ length: 1024 }, (_, index) => Number(index === 0));
const streamPath = "/api/agent/workflow/stream";
const viewers = {
  a: { id: 830001, login: "slice3b-a", accessToken: "synthetic-slice3b-token-a" },
  b: { id: 830002, login: "slice3b-b", accessToken: "synthetic-slice3b-token-b" },
};
type Account = keyof typeof viewers;
type Login = { id: number; cookie: string; csrfToken: string; response: LightMyRequestResponse };
type Headers = Record<string, string>;

function cookiePair(response: LightMyRequestResponse, name: string) {
  const cookies = [response.headers["set-cookie"] ?? []].flat();
  const line = cookies.find((value) => value.startsWith(name + "="));
  expect(line, name).toBeDefined();
  return line!.split(";")[0];
}

function result<T = unknown>(response: LightMyRequestResponse): T {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: { data: T } }>().result.data;
}

function expectError(response: LightMyRequestResponse, status: number, code: string, message?: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({
    error: { data: { code, httpStatus: status }, ...(message && { message }) },
  });
}

const writeHeaders = (actor: Login) => ({ origin, cookie: actor.cookie, "x-csrf-token": actor.csrfToken });

describe.skipIf(!connectionString)("invite beta Slice 3B over Fastify and PostgreSQL 16", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let a: Login;
  let b: Login;
  let ms: number;
  const now = () => new Date(ms);
  const queries: string[] = [];
  const challenges = new Map<string, string>();
  const unexpectedFetch = vi.fn(async () => { throw new Error("External fetch is disabled in integration tests"); });
  const unexpectedSocket = vi.fn(() => { throw new Error("External sockets are disabled in integration tests"); });

  const getFollowing = vi.fn<GitHubCollector["getFollowing"]>();
  const getRepositoryStats = vi.fn();
  const createGitHubCollector = vi.fn(() => ({ getFollowing, getRepositoryStats }));
  const pipelineRun = vi.fn();
  const runEmbeddingsInBackground = vi.fn();
  const createPipeline = vi.fn(() => ({ run: pipelineRun, runEmbeddingsInBackground }));
  const structuredComplete = vi.fn();
  const complete = vi.fn();
  const getAI = vi.fn(() => ({ structuredComplete, complete }));
  const embed = vi.fn();
  const createEmbedder = vi.fn(() => ({ embed }));
  const runAgentWorkflow = vi.fn<NonNullable<ExternalServicesOverrides["runAgentWorkflow"]>>();

  const provider: GitHubOAuthProvider = {
    buildAuthorizeUrl({ state, codeChallenge }) {
      challenges.set(state, codeChallenge);
      return "https://github.example.invalid/authorize?" + new URLSearchParams({
        state, code_challenge: codeChallenge, code_challenge_method: "S256",
      });
    },
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const [account, state] = code.split(":");
      if (!Object.hasOwn(viewers, account) || redirectUri !== callbackUrl ||
          challenges.get(state) !== computePkceChallengeS256(codeVerifier)) {
        throw new Error("Synthetic OAuth exchange rejected");
      }
      challenges.delete(state);
      return { accessToken: viewers[account as Account].accessToken, grantedScope: "" };
    },
    async fetchViewer({ accessToken }) {
      const viewer = Object.values(viewers).find((candidate) => candidate.accessToken === accessToken);
      if (!viewer) throw new Error("Unexpected synthetic OAuth credential");
      return { id: viewer.id, login: viewer.login };
    },
  };

  beforeAll(async () => {
    const url = new URL(connectionString!);
    expect(process.env.TEST_DATABASE_ADMIN_URL).toBeDefined();
    expect(url.pathname).toMatch(/^\/devscope_test_[a-f0-9]{12}$/);
    const connect = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
      if (Number(args[0]) !== Number(url.port || 5432) || args[1] !== url.hostname) return unexpectedSocket();
      return Reflect.apply(connect, this, args);
    });
    vi.stubGlobal("fetch", unexpectedFetch);
    vi.stubEnv("GITHUB_TOKEN", "synthetic-shared-token");
    vi.stubEnv("DATABASE_URL", undefined);

    pool = new pg.Pool({ connectionString, max: 4 });
    db = drizzle(pool, { logger: { logQuery: (query) => queries.push(query) } });
    const version = await pool.query<{ version: string }>("select current_setting('server_version_num') as version");
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);
  });

  beforeEach(async () => {
    ms = baseTime;
    queries.length = 0;
    challenges.clear();
    vi.clearAllMocks();
    getFollowing.mockResolvedValue([]);
    getRepositoryStats.mockRejectedValue(new PrivateRepositoryNotAllowedError());
    pipelineRun.mockRejectedValue(new Error("Unexpected collection"));
    structuredComplete.mockResolvedValue({
      healthScore: 88, activityLevel: "high", recommendation: "watch", summary: "Synthetic analysis",
      keyMetrics: { starsGrowthRate: 1, issueResolutionRate: 80, contributorDiversityScore: 55 },
      riskFactors: [], opportunities: [],
    });
    complete.mockResolvedValue("Synthetic answer");
    embed.mockResolvedValue(vector);
    runAgentWorkflow.mockRejectedValue(new Error("Unexpected workflow"));
    app = buildApiApp({
      mode: "invite-beta", db, origin, sessionPepper: pepper, credentialEncryptionKey: encryptionKey,
      oauthCallbackUrl: callbackUrl, oauthProvider: provider, now,
      rateLimits: { github_io: 4, ai_io: 4, job_enqueue: 3, maxConcurrentSsePerUser: 1 },
      externalServices: { createGitHubCollector, createPipeline, getAI, createEmbedder, runAgentWorkflow },
    });
    a = await login("a");
    b = await login("b");
  });

  afterEach(async () => {
    try {
      await app?.close();
      expect(unexpectedFetch).not.toHaveBeenCalled();
      expect(unexpectedSocket).not.toHaveBeenCalled();
    } finally {
      await db?.execute(sql`TRUNCATE users, repositories, invitations, oauth_states, jobs, audit_events,
        github_discovery_snapshots CASCADE`);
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

  async function login(account: Account, invited = true): Promise<Login> {
    const invite = invited ? await createInvitation(db, { pepper, now: now() }) : undefined;
    const start = await app.inject({
      method: "POST", url: "/api/auth/oauth/start", headers: { origin }, payload: { inviteToken: invite?.token },
    });
    expect(start.statusCode, start.body).toBe(200);
    const { state } = start.json<{ state: string }>();
    const response = await app.inject({
      url: callbackUrl.replace(origin, "") + "?" + new URLSearchParams({ state, code: account + ":" + state }),
      headers: { cookie: cookiePair(start, "devscope_oauth_bind") },
    });
    expect(response.statusCode, response.body).toBe(200);
    const { user, csrfToken } = response.json<{ user: { id: number }; csrfToken: string }>();
    return { id: user.id, cookie: cookiePair(response, "devscope_session"), csrfToken, response };
  }

  async function seedRepository(name: string, id: string, watcher?: Login) {
    const fullName = "slice3b/" + name;
    const [repo] = await db.insert(repositories).values({
      name, owner: "slice3b", fullName, url: "https://github.com/" + fullName, githubRepositoryId: id,
    }).returning();
    if (watcher) {
      await db.insert(userWatchedRepositories).values({ userId: watcher.id, repoId: repo.id, repoFullName: fullName });
    }
    return repo;
  }

  function followingRepo(name: string, id: string, isPrivate: boolean): GitHubFollowingRepo {
    return {
      name, owner: "slice3b", fullName: "slice3b/" + name, githubRepositoryId: id, isPrivate,
      url: "https://github.com/slice3b/" + name, description: null, stars: 10, language: null,
      starredAt: now(), updatedAt: now(),
    };
  }

  describe.each(["/trpc", "/api/trpc"])("%s", (prefix) => {
    function query(path: string, headers: Headers = {}, input?: object) {
      const suffix = input === undefined ? "" : "?input=" + encodeURIComponent(JSON.stringify(input));
      return app.inject({ url: prefix + "/" + path + suffix, headers });
    }

    function mutation(path: string, headers: Headers, payload = {}) {
      return app.inject({ method: "POST", url: prefix + "/" + path, headers, payload });
    }

    async function issuePat(actor: Login, scope: "read" | "write") {
      const { token } = result<{ token: string }>(
        await mutation("personalAccessToken.create", writeHeaders(actor), { label: "Slice 3B " + scope, scope }),
      );
      return { authorization: "Bearer " + token };
    }

    it("encrypts OAuth credentials and requires explicit sync to write only the current user's public follows", async () => {
      const [stored] = await db.select().from(githubCredentials).where(eq(githubCredentials.userId, a.id));
      expect(stored.encryptedAccessToken).toMatch(/^v1:/);
      expect(decryptGitHubAccessToken(stored.encryptedAccessToken, encryptionKey)).toBe(viewers.a.accessToken);
      const exposed = JSON.stringify([a.response.body, a.response.headers, await db.select().from(auditEvents)]);
      expect(exposed).not.toContain(viewers.a.accessToken);
      expect(exposed).not.toContain(stored.encryptedAccessToken);

      const followed = await seedRepository("popular", "830011", b);
      const privateRepo = await seedRepository("private", "830012");
      const publicFollow = followingRepo(followed.name, followed.githubRepositoryId!, false);
      const privateFollow = followingRepo(privateRepo.name, privateRepo.githubRepositoryId!, true);
      const undiscovered = followingRepo("not-collected", "830013", false);
      getFollowing.mockResolvedValue([publicFollow, privateFollow, undiscovered]);

      expect(result(await query("getFollowing", { cookie: a.cookie }, { limit: 12 }))).toMatchObject([
        { fullName: followed.fullName }, { fullName: undiscovered.fullName },
      ]);
      expect(createGitHubCollector).toHaveBeenCalledWith(viewers.a.accessToken, { allowEnvFallback: false });
      expect(getFollowing).toHaveBeenCalledWith(undefined, 12, { publicOnly: true });
      expect(await db.select().from(userWatchedRepositories)).toMatchObject([{ userId: b.id, starredAt: null }]);

      expect(result(await mutation("syncFollowing", writeHeaders(a), { limit: 12 }))).toEqual({ synced: 1, total: 2 });
      ms += 1_000;
      getFollowing.mockResolvedValue([{ ...publicFollow, starredAt: now() }]);
      expect(result(await mutation("syncFollowing", writeHeaders(a)))).toEqual({ synced: 1, total: 1 });
      expect(await db.select().from(userWatchedRepositories).where(eq(userWatchedRepositories.userId, a.id)))
        .toMatchObject([{ repoId: followed.id, starredAt: now() }]);
      expect(await db.select().from(userWatchedRepositories).where(eq(userWatchedRepositories.userId, b.id)))
        .toMatchObject([{ repoId: followed.id, starredAt: null }]);
    });

    it("refuses private stats and collection, and fails closed on revoked credentials and inactive users", async () => {
      const repo = "slice3b/private";
      const read = { cookie: a.cookie };
      const write = writeHeaders(a);
      await seedRepository("private", "830012");
      pipelineRun.mockResolvedValue({ status: "failed", errorCode: "PRIVATE_REPOSITORY_NOT_ALLOWED" });
      expectError(await query("getRepositoryStats", read, { repo }), 403, "FORBIDDEN",
        "Only public repositories are supported");
      expect(getRepositoryStats).toHaveBeenCalledWith("slice3b", "private", { publicOnly: true });
      expectError(await mutation("collectRepository", write, { repo }), 403, "FORBIDDEN",
        "Only public repositories are supported");
      expect(createPipeline).toHaveBeenCalledWith(db, {
        githubToken: viewers.a.accessToken, allowEnvFallback: false, publicOnly: true,
      });
      pipelineRun.mockRejectedValueOnce(new PrivateRepositoryNotAllowedError());
      expectError(await mutation("collectRepository", write, { repo }), 403, "FORBIDDEN");
      pipelineRun.mockResolvedValueOnce({ status: "failed", errorCode: "GITHUB_CREDENTIAL_REQUIRED" });
      expectError(await mutation("collectRepository", write, { repo }), 412, "PRECONDITION_FAILED");
      expectError(await query("getRepositoryStats", read, { repo: "owner/repo?query" }), 400, "BAD_REQUEST");
      expectError(await mutation("collectRepository", write, { repo: "../no/route" }), 400, "BAD_REQUEST");
      expect(await db.select().from(userWatchedRepositories)).toEqual([]);
      expect(runEmbeddingsInBackground).not.toHaveBeenCalled();

      await revokeUserGitHubCredential(db, a.id, now());
      expectError(await mutation("collectRepository", write, { repo }), 412, "PRECONDITION_FAILED");
      ms += 60_000;
      expectError(await query("getRepositoryStats", read, { repo }), 412, "PRECONDITION_FAILED", "GitHub credential required");
      await db.update(users).set({ accountStatus: "disabled" }).where(eq(users.id, b.id));
      expectError(await query("getRepositoryStats", { cookie: b.cookie }, { repo }), 401, "UNAUTHORIZED");
      expect(createGitHubCollector).toHaveBeenCalledExactlyOnceWith(viewers.a.accessToken, { allowEnvFallback: false });
      expect(createPipeline).toHaveBeenCalledTimes(3);
    });

    it("requires unarchived follows and owned saves before AI calls and job enqueue", async () => {
      const repo = await seedRepository("owner-only", "830021", a);
      const [resource] = await db.insert(externalResources).values({
        userId: a.id, resourceType: "article", url: "https://example.invalid/slice3b",
        canonicalUrl: "https://example.invalid/slice3b", title: "Synthetic", ingestionMode: "content",
      }).returning();
      await db.insert(externalResourceSaves).values({ userId: a.id, resourceId: resource.id });
      const analyze = { owner: repo.owner, repo: repo.name };
      const search = { repo: repo.fullName, query: "project setup" };
      const routes = [
        ["analyzeRepository", analyze],
        ["semanticSearch", search],
        ["startHealthAnalysis", { repoFullName: repo.fullName }],
        ["externalResources.requestContent", { resourceId: resource.id }],
      ] as const;

      for (const [path, input] of routes) {
        expectError(await mutation(path, writeHeaders(b), input), 404, "NOT_FOUND", "Resource not found");
      }
      expectError(await mutation("semanticSearch", writeHeaders(b), { ...search, repo: "slice3b/nonexistent" }),
        404, "NOT_FOUND", "Resource not found");
      expect(getAI).not.toHaveBeenCalled();
      expect(createEmbedder).not.toHaveBeenCalled();
      expect(await db.select().from(jobs)).toEqual([]);

      await db.insert(repoChunks).values({
        repoId: repo.id, content: "Synthetic documentation for the repository setup and integration tests.",
        chunkType: "readme", chunkIndex: 0, embedding: vector,
      });
      expect(result(await mutation("analyzeRepository", writeHeaders(a), analyze))).toMatchObject({ healthScore: 88 });
      expect(result(await mutation("semanticSearch", writeHeaders(a), search))).toMatchObject({ answer: "Synthetic answer" });
      expect(embed).toHaveBeenCalledWith(search.query);
      expect(result(await mutation("startHealthAnalysis", writeHeaders(a), routes[2][1]))).toMatchObject({ deduplicated: false });
      expect(result(await mutation("externalResources.requestContent", writeHeaders(a), routes[3][1]))).toMatchObject({ status: "pending" });
      expect(await db.select().from(jobs)).toEqual(expect.arrayContaining([
        expect.objectContaining({ ownerUserId: a.id, type: "analysis.health", source: "manual" }),
        expect.objectContaining({ ownerUserId: a.id, type: "external-resource.content", source: "manual" }),
      ]));
    });

    it("isolates graph, radar and Trending job status and keeps shared snapshots separate", async () => {
      const readA = { cookie: a.cookie };
      const readB = { cookie: b.cookie };
      const writeA = writeHeaders(a);
      const graph = "graph.getRebuildGraphStatus";
      const radar = "discovery.getRadarSyncStatus";
      const trending = "discovery.getTrendingSyncStatus";
      expect(result(await query("discovery.getSharedDiscovery", readA))).toBeNull();
      const payload = createGithubDiscoveryJobPayload(now());
      await enqueueJob(db, {
        principalKind: "system", principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY, source: "scheduled",
        type: GITHUB_DISCOVERY_SCHEDULED_JOB, idempotencyKey: GITHUB_DISCOVERY_JOB_KEY, payload,
      });
      await enqueueJob(db, {
        principalKind: "system", principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY, source: "scheduled",
        type: GITHUB_TRENDING_SCHEDULED_JOB, idempotencyKey: GITHUB_TRENDING_SYNC_JOB_KEY,
      });

      for (const [start, status] of [
        ["graph.startRebuildGraph", graph],
        ["discovery.startRadarSync", radar],
        ["discovery.startTrendingSync", trending],
      ]) {
        expect(result(await mutation(start, writeA))).toMatchObject({ status: "running", alreadyRunning: false });
        expect(result(await query(status, readA))).toMatchObject({ status: "running" });
        expect(result(await query(status, readB))).toMatchObject({ status: "idle" });
      }
      for (const key of [GRAPH_REBUILD_JOB_KEY, GITHUB_DISCOVERY_JOB_KEY]) {
        await db.update(jobs).set({ status: "blocked_auth", lastError: "GitHub credential required", completedAt: now() })
          .where(sql`${jobs.ownerUserId} = ${a.id} AND ${jobs.idempotencyKey} = ${key}`);
      }
      for (const status of [graph, radar]) {
        expect(result(await query(status, readA))).toMatchObject({ status: "failed", error: "GitHub credential required" });
      }
      await revokeUserGitHubCredential(db, a.id, now());
      ms += 60_000;
      expectError(await mutation("discovery.startRadarSync", writeA), 412, "PRECONDITION_FAILED");
      expectError(await mutation("graph.startRebuildGraph", writeA), 412, "PRECONDITION_FAILED");
      expect(result(await query(radar, readA))).toMatchObject({ status: "failed" });

      const fullName = "slice3b/shared-discovery";
      const { snapshot, entries } = await saveSharedGitHubDiscoverySnapshot(db, {
        source: "github_search", query: "is:public", fetchedAt: now(), snapshotDate: "2026-12-04",
        entries: [{ rank: 1, fullName, name: "shared-discovery", owner: "slice3b", url: "https://github.com/" + fullName }],
      });
      const shared = result(await query("discovery.getSharedDiscovery", readA));
      expect(shared).toMatchObject({
        snapshot: {
          fetchedAt: snapshot.fetchedAt.toISOString(),
          createdAt: snapshot.createdAt.toISOString(),
          updatedAt: snapshot.updatedAt.toISOString(),
        },
        entries: [{ fullName, createdAt: entries[0].createdAt.toISOString() }],
      });
      expect(result(await query("discovery.getSharedDiscovery", readB))).toEqual(
        shared,
      );
      expect(result(await query("discovery.getRadar", readA))).toEqual([]);
    });

    it("allows maintenance only for admin sessions and keeps greet disabled before DB access", async () => {
      const start = "discovery.startRepositoryIdentityBackfill";
      const status = "discovery.getRepositoryIdentityBackfillStatus";
      expectError(await mutation(start, writeHeaders(a)), 403, "FORBIDDEN");
      expectError(await query(status, { cookie: a.cookie }), 403, "FORBIDDEN");
      await bootstrapAdminUser(db, { userId: a.id, now: now() });
      const admin = await login("a", false);
      const pat = await issuePat(admin, "write");
      expectError(await mutation(start, pat), 403, "FORBIDDEN");
      expectError(await query(status, pat), 403, "FORBIDDEN");
      expect(result(await query(status, { cookie: admin.cookie }))).toMatchObject({ status: "idle" });
      const version = "synthetic-3b";
      const { jobId } = result<{ jobId: number }>(await mutation(start, writeHeaders(admin), { version }));
      expect(result(await query(status, { cookie: admin.cookie }))).toMatchObject({ status: "running", version });
      expect(await db.select().from(jobs).where(eq(jobs.id, jobId))).toMatchObject([{
        ownerUserId: null, principalKind: "system", principalKey: "system:maintenance", source: "maintenance",
        payload: { requestedByUserId: a.id },
      }]);
      expect(await db.select().from(auditEvents).where(eq(auditEvents.action, "admin.backfill.start")))
        .toMatchObject([{ actorUserId: a.id, outcome: "success", targetId: String(jobId) }]);

      const before = queries.length;
      expectError(await query("greet"), 403, "FORBIDDEN");
      expectError(await mutation("greet", writeHeaders(a)), 403, "FORBIDDEN");
      expect(queries.slice(before)).toEqual([]);
    });

    it("enforces and audits separate per-user quotas across procedures", async () => {
      const repo = await seedRepository("quota", "830031", a);
      const read = { cookie: a.cookie };
      const write = writeHeaders(a);
      const analysis = { owner: repo.owner, repo: repo.name };
      const graph = "graph.startRebuildGraph";
      for (let count = 0; count < 4; count++) {
        result(await query("getFollowing", read));
        result(await mutation("analyzeRepository", write, analysis));
        if (count < 3) result(await mutation(graph, write));
      }
      for (const response of [
        await mutation("syncFollowing", write),
        await mutation("semanticSearch", write, { repo: repo.fullName, query: "test" }),
        await mutation("discovery.startTrendingSync", write),
      ]) {
        expectError(response, 429, "TOO_MANY_REQUESTS", "Rate limit exceeded");
      }
      expect(getFollowing).toHaveBeenCalledTimes(4);
      expect(structuredComplete).toHaveBeenCalledTimes(4);
      expect(createEmbedder).not.toHaveBeenCalled();
      const audit = await db.select().from(auditEvents).where(eq(auditEvents.action, "quota.exceeded"));
      expect(audit).toHaveLength(3);
      for (const [bucket, limit, path] of [
        ["github_io", 4, "syncFollowing"],
        ["ai_io", 4, "semanticSearch"],
        ["job_enqueue", 3, "discovery.startTrendingSync"],
      ]) {
        expect(audit).toContainEqual(expect.objectContaining({
          actorUserId: a.id, outcome: "denied", targetType: "quota", targetId: bucket,
          metadata: { bucket, limit, windowMs: 60_000, path },
        }));
      }
      expect(result(await query("getFollowing", { cookie: b.cookie }))).toEqual([]);
      ms += 60_000;
      expect(result(await query("getFollowing", read))).toEqual([]);
    });

    it.each(["missing", "revoked"] as const)("rejects %s GitHub credentials before consuming quotas", async (state) => {
      const repo = await seedRepository("credential-gate", "830040", a);
      const input = { repos: [repo.fullName], analysisType: "single_repo" };
      const stream = (actor: Login) => app.inject({
        method: "POST", url: streamPath, headers: writeHeaders(actor), payload: input,
      });
      const startHealth = (actor: Login) => mutation("startHealthAnalysis", writeHeaders(actor), { repoFullName: repo.fullName });

      if (state === "missing") {
        await db.delete(githubCredentials).where(eq(githubCredentials.userId, a.id));
      } else {
        await revokeUserGitHubCredential(db, a.id, now());
      }
      for (let count = 0; count < 5; count++) {
        for (const denied of [
          await startHealth(a),
          await mutation("graph.startRebuildGraph", writeHeaders(a)),
          await mutation("discovery.startRadarSync", writeHeaders(a)),
          await mutation("syncFollowing", writeHeaders(a)),
          await mutation("collectRepository", writeHeaders(a), { repo: repo.fullName }),
          await query("getFollowing", { cookie: a.cookie }),
          await query("getRepositoryStats", { cookie: a.cookie }, { repo: repo.fullName }),
        ]) {
          expectError(denied, 412, "PRECONDITION_FAILED", "GitHub credential required");
        }
        const response = await stream(a);
        expect(response.statusCode, response.body).toBe(412);
        expect(response.json()).toEqual({ error: "GITHUB_CREDENTIAL_REQUIRED" });
        expect(response.headers["content-type"]).toMatch(/^application\/json/);
        expect(response.headers["x-accel-buffering"]).toBeUndefined();
      }
      expect(runAgentWorkflow).not.toHaveBeenCalled();
      expect(await db.select().from(jobs)).toEqual([]);
      expect(await db.select().from(workflowExecutions)).toEqual([]);
      expect(await db.select().from(auditEvents).where(eq(auditEvents.action, "quota.exceeded"))).toEqual([]);

      // A fresh login restores credentials without resetting the principal's quotas.
      const restored = await login("a", false);
      expect(restored.id).toBe(a.id);
      const health = result<{ executionId: string; deduplicated: boolean }>(await startHealth(restored));
      expect(health.deduplicated).toBe(false);
      expect(await db.select().from(jobs)).toMatchObject([{
        ownerUserId: a.id, type: "analysis.health", payload: { executionId: health.executionId, repoFullName: repo.fullName },
      }]);
      result(await mutation("graph.startRebuildGraph", writeHeaders(restored)));
      result(await mutation("discovery.startRadarSync", writeHeaders(restored)));
      runAgentWorkflow.mockResolvedValue({ executionId: "synthetic-gate-stream" } as RunWorkflowResult);
      for (let count = 0; count < 4; count++) {
        expect(result(await query("getFollowing", { cookie: restored.cookie }))).toEqual([]);
        const response = await stream(restored);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.headers["content-type"]).toBe("text/event-stream");
      }
      expect(runAgentWorkflow).toHaveBeenCalledTimes(4);
    });

    it("authorizes and limits SSE before streaming, then releases the user's slot", async () => {
      const owned = await seedRepository("stream", "830041", a);
      const archived = await seedRepository("archived", "830042", a);
      await db.update(userWatchedRepositories).set({ isArchived: true }).where(eq(userWatchedRepositories.repoId, archived.id));
      const input = { repos: [owned.fullName], analysisType: "single_repo" };
      const stream = (headers: Headers, payload: object = input) => app.inject({
        method: "POST", url: streamPath, headers, payload,
      });
      const readPat = await issuePat(a, "read");
      const writePat = await issuePat(a, "write");
      const denied = [
        [401, await stream({})],
        [403, await stream({ origin, cookie: a.cookie })],
        [403, await stream(readPat)],
        [403, await stream({ ...writePat, "x-user-id": String(b.id) })],
        [403, await stream(writePat, { ...input, userId: b.id })],
        [400, await stream(writePat, { ...input, repos: [] })],
        [404, await stream(writeHeaders(b))],
        [404, await stream(writeHeaders(a), { ...input, repos: [owned.fullName, archived.fullName] })],
      ] as const;
      for (const [code, response] of denied) {
        expect(response.statusCode, response.body).toBe(code);
        expect(response.headers["content-type"]).toMatch(/^application\/json/);
      }
      expect(runAgentWorkflow).not.toHaveBeenCalled();

      let notifyStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
      let finishWorkflow: () => void = () => undefined;
      const workflowMayFinish = new Promise<void>((resolve) => { finishWorkflow = resolve; });
      const executionId = "synthetic-stream";
      const emitEvents: NonNullable<ExternalServicesOverrides["runAgentWorkflow"]> = async (_db, _userId, _input, callbacks) => {
        callbacks?.onEvent?.({ type: "init", data: { executionId, timestamp: now().toISOString() } });
        callbacks?.onEvent?.({ type: "complete", data: { executionId, status: "completed", timestamp: now().toISOString() } });
        return { executionId, reportPath: "" } as RunWorkflowResult;
      };
      runAgentWorkflow.mockImplementation(emitEvents).mockImplementationOnce(async (...args) => {
        notifyStarted();
        await workflowMayFinish;
        return emitEvents(...args);
      });
      const inFlight = stream(writeHeaders(a)).then((response) => response);
      try {
        await Promise.race([
          started,
          inFlight.then((response) => { throw new Error("Expected an open SSE request, got " + response.body); }),
        ]);
        const concurrent = await stream(writePat);
        expect(concurrent.statusCode, concurrent.body).toBe(429);
        expect(concurrent.headers["content-type"]).toMatch(/^application\/json/);
        expect(runAgentWorkflow).toHaveBeenCalledTimes(1);
      } finally {
        finishWorkflow();
      }

      const sessionStream = await inFlight;
      expect(sessionStream.statusCode, sessionStream.body).toBe(200);
      expect(sessionStream.headers["content-type"]).toBe("text/event-stream");
      expect(sessionStream.headers["access-control-allow-origin"]).toBe(origin);
      expect(sessionStream.headers["access-control-allow-credentials"]).toBe("true");
      expect(sessionStream.headers.vary).toBe("Origin");
      expect(sessionStream.body).toContain('data: {"type":"init"');
      expect(sessionStream.body).toContain('"status":"completed"');

      const patStream = await stream({ ...writePat, origin: "https://untrusted.example.invalid" });
      expect(patStream.statusCode, patStream.body).toBe(200);
      expect(patStream.headers["access-control-allow-origin"]).toBeUndefined();
      expect(patStream.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(patStream.body).toContain('"status":"completed"');
      expect(runAgentWorkflow).toHaveBeenCalledTimes(2);
      expect(runAgentWorkflow).toHaveBeenLastCalledWith(
        db, a.id, input, expect.objectContaining({ onEvent: expect.any(Function) }),
        {
          signal: expect.any(AbortSignal), githubToken: viewers.a.accessToken,
          allowEnvGitHubFallback: false, allowedRepos: input.repos, publicOnly: true,
        },
      );
      for (let count = 0; count < 2; count++) {
        expect((await stream(writeHeaders(a))).statusCode).toBe(200);
      }
      for (let count = 0; count < 2; count++) {
        expect((await stream(writeHeaders(a))).statusCode).toBe(429);
      }
      const quotaAudits = await db.select().from(auditEvents).where(eq(auditEvents.action, "quota.exceeded"));
      expect(quotaAudits).toHaveLength(3);
      expect(quotaAudits).toEqual(expect.arrayContaining([
        expect.objectContaining({ actorUserId: a.id, targetId: "sse_concurrency" }),
      ]));
      expect(quotaAudits.filter((audit) => audit.targetId === "ai_io")).toMatchObject([
        { actorUserId: a.id }, { actorUserId: a.id },
      ]);
      expect(await db.select().from(auditEvents).where(eq(auditEvents.action, "pat.scope_denied")))
        .toMatchObject([{ actorUserId: a.id, outcome: "denied" }]);
    });
  });
});
