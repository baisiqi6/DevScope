import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubClient } from "@devscope/shared";

const {
  mockClaimNextJob,
  mockFailJob,
  mockRecoverExpiredJobs,
  mockRenewJobLease,
  mockRebuildRepoGraph,
  mockCompleteJob,
  mockAssertJobLease,
  mockBlockJobForAuth,
} = vi.hoisted(() => ({
  mockClaimNextJob: vi.fn(),
  mockFailJob: vi.fn(),
  mockRecoverExpiredJobs: vi.fn().mockResolvedValue(0),
  mockRenewJobLease: vi.fn().mockResolvedValue({}),
  mockRebuildRepoGraph: vi.fn().mockResolvedValue({
    similarityEdges: 0, dependencyEdges: 0, pooledRepos: 0, sbomBackfilled: 0,
    stages: [], budget: { depsDev: { used: 0, limit: 1 }, github: { used: 0, limit: 1 } },
  }),
  mockCompleteJob: vi.fn().mockResolvedValue({ id: 0, status: "succeeded" }),
  mockAssertJobLease: vi.fn().mockResolvedValue(undefined),
  mockBlockJobForAuth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@devscope/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devscope/db")>();
  return {
    ...actual,
    claimNextJob: mockClaimNextJob,
    failJob: mockFailJob,
    recoverExpiredJobs: mockRecoverExpiredJobs,
    renewJobLease: mockRenewJobLease,
    rebuildRepoGraph: mockRebuildRepoGraph,
    completeJob: mockCompleteJob,
    assertJobLease: mockAssertJobLease,
    blockJobForAuth: mockBlockJobForAuth,
  };
});

import { executeJob as executeWorkerJob, runWorker, type WorkerDependencies } from "./worker";
import {
  GITHUB_DISCOVERY_JOB,
  GITHUB_DISCOVERY_SCHEDULED_JOB,
  GITHUB_TRENDING_SYNC_JOB,
  GITHUB_TRENDING_SCHEDULED_JOB,
  GitHubCredentialRequiredError,
  SYSTEM_MAINTENANCE_PRINCIPAL_KEY,
  SYSTEM_SCHEDULER_PRINCIPAL_KEY,
  type RebuildRepoGraphOptions,
  type Db,
  type Job,
  GRAPH_REBUILD_JOB,
  HEALTH_ANALYSIS_JOB,
  REPOSITORY_IDENTITY_BACKFILL_JOB,
  EXTERNAL_RESOURCE_CONTENT_JOB,
} from "@devscope/db";

function executeJob(db: Db, job: Job, dependencies: WorkerDependencies = {}) {
  return executeWorkerJob(db, job, { isUserActive: async () => true, ...dependencies });
}

const healthPayload = {
  executionId: "550e8400-e29b-41d4-a716-446655440000",
  repoFullName: "owner/repo",
};

function healthAnalysisJob() {
  return createJob({
    type: HEALTH_ANALYSIS_JOB,
    idempotencyKey: "analysis:health:owner/repo",
    payload: healthPayload,
  });
}

describe("Worker 任务执行", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [false, undefined, undefined],
    [false, "synthetic-system-token", "synthetic-system-token"],
    [true, undefined, "synthetic-legacy-token"],
  ])("定时发现按 fallback=%s 选择凭据（系统凭据 %s）", async (allowEnvFallback, systemToken, token) => {
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", systemToken);
    vi.stubEnv("GITHUB_TOKEN", "synthetic-legacy-token");
    const searchRepositories = vi.fn().mockResolvedValue([]);
    await executeJob({} as Db, createJob({
      type: GITHUB_DISCOVERY_SCHEDULED_JOB,
      ownerUserId: null, principalKind: "system", principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY, source: "scheduled",
    }), {
      allowEnvGitHubFallback: allowEnvFallback, searchRepositories,
      pruneSharedDiscoverySnapshots: vi.fn().mockResolvedValue(0),
    });

    expect(searchRepositories).toHaveBeenCalledWith(
      expect.stringContaining(" is:public"), expect.anything(), { token, allowEnvFallback },
    );
  });

  it("正文任务校验 owner/save 后写入独立 content 并完成状态", async () => {
    let selectCount = 0;
    let txSelectCount = 0;
    const resource = { id: 9, url: "https://example.com/a", userId: 7, ingestionMode: "content", contentStatus: "not_requested" };
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(selectCount++ === 0 ? [resource] : [{ resourceId: 9 }]) })),
        })),
      })),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 9 }]) })) })) })),
      transaction: vi.fn(async (callback: (tx: any) => Promise<unknown>) => callback({
        select: vi.fn(() => {
          txSelectCount += 1;
          if (txSelectCount === 1) {
            return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => ({ for: vi.fn().mockResolvedValue([resource]) })) })) })) };
          }
          return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue([{ resourceId: 9 }]) })) })) };
        }),
        insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoUpdate: vi.fn().mockResolvedValue([]) })) })),
        update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 9 }]) })) })) })),
      })),
    };
    const ingestExternalResource = vi.fn().mockResolvedValue({
      status: "success", contentType: "html", text: "body", bytes: 4,
      finalUrl: "https://example.com/a", title: "A",
    });
    await expect(executeJob(db as any, {
      id: 1, ownerUserId: 7, principalKind: "user", principalKey: "user:7", source: "manual",
      type: EXTERNAL_RESOURCE_CONTENT_JOB,
      idempotencyKey: "external-resource:content:9", payload: { resourceId: 9 },
      status: "running", priority: 0, attempt: 1, maxAttempts: 3,
      availableAt: new Date(), leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 1000),
      lastError: null, startedAt: new Date(), completedAt: null, createdAt: new Date(), updatedAt: new Date(), result: null, progress: null,
    } as any, { ingestExternalResource, workerId: "worker-test", now: () => new Date() })).resolves.toMatchObject({ status: "completed", resourceId: 9 });
    expect(ingestExternalResource).toHaveBeenCalledWith(resource.url);
  });

  it("已完成正文的重试不会再次抓取或覆盖旧内容", async () => {
    let selectCount = 0;
    const ingestExternalResource = vi.fn();
    let txSelectCount = 0;
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(selectCount++ === 0
            ? [{ id: 9, url: "https://example.com/a", userId: 7, ingestionMode: "content", contentStatus: "completed" }]
            : [{ resourceId: 9 }]) })),
        })),
      })),
      transaction: vi.fn(async (callback: (tx: any) => Promise<unknown>) => callback({
        select: vi.fn(() => {
          txSelectCount += 1;
          if (txSelectCount === 1) {
            return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => ({ for: vi.fn().mockResolvedValue([{ id: 9, url: "https://example.com/a", userId: 7, ingestionMode: "content", contentStatus: "completed" }]) })) })) })) };
          }
          return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue([{ resourceId: 9 }]) })) })) };
        }),
      })),
    };
    await expect(executeJob(db as any, {
      id: 2, ownerUserId: 7, principalKind: "user", principalKey: "user:7", source: "manual",
      type: EXTERNAL_RESOURCE_CONTENT_JOB,
      payload: { resourceId: 9 },
    } as any, { ingestExternalResource, workerId: "worker-test" })).resolves.toMatchObject({ status: "already_completed" });
    expect(ingestExternalResource).not.toHaveBeenCalled();
  });
  it("将 GitHub Search 结果写入用户候选池", async () => {
    const searchRepositories = vi.fn().mockResolvedValue([{
      githubRepoId: "123",
      fullName: "owner/repo",
      owner: "owner",
      name: "repo",
      description: "Repository",
      language: "TypeScript",
      stars: 100,
      forks: 10,
      openIssues: 2,
      topics: ["agents"],
      createdAt: new Date("2026-07-10T00:00:00.000Z"),
      updatedAt: new Date("2026-07-16T00:00:00.000Z"),
      pushedAt: new Date("2026-07-16T00:00:00.000Z"),
    }]);
    const upsertCandidate = vi.fn().mockResolvedValue({ id: 1 });
    const getInterestProfile = vi.fn().mockResolvedValue({
      totalRepositories: 2,
      languages: { typescript: 2 },
    });

    await expect(executeJob({} as any, createJob(), {
      searchRepositories,
      upsertCandidate,
      getInterestProfile,
      now: () => new Date("2026-07-16T00:00:00.000Z"),
    })).resolves.toEqual({
      source: "github_search",
      query: "created:>=2026-07-09 stars:>=10 archived:false fork:false",
      discovered: 1,
      upserted: 1,
    });

    expect(searchRepositories).toHaveBeenCalledWith(
      "created:>=2026-07-09 stars:>=10 archived:false fork:false",
      { limit: 20, sort: "stars", order: "desc" },
      { token: process.env.GITHUB_TOKEN || undefined, allowEnvFallback: true },
    );
    expect(upsertCandidate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: 7,
      fullName: "owner/repo",
      source: "github_search",
      deterministicScore: expect.any(Number),
      scoreBreakdown: expect.objectContaining({
        languageAffinity: 25,
        freshness: 25,
      }),
      evidence: expect.objectContaining({
        query: "created:>=2026-07-09 stars:>=10 archived:false fork:false",
        topics: ["agents"],
        interestProfile: expect.objectContaining({ totalRepositories: 2 }),
      }),
    }));
  });

  it("无用户凭据时阻止 GitHub Search，禁用账号时取消任务", async () => {
    const searchRepositories = vi.fn().mockResolvedValue([]);
    const dependencies = {
      searchRepositories,
      getInterestProfile: vi.fn(),
      allowEnvGitHubFallback: false,
      resolveUserGitHubToken: vi.fn().mockResolvedValue(null),
      isUserActive: vi.fn().mockResolvedValue(true),
    };
    await expect(executeJob({} as never, createJob(), dependencies))
      .rejects.toHaveProperty("name", "WorkerJobAuthBlockedError");
    dependencies.isUserActive.mockResolvedValue(false);
    await expect(executeJob({} as never, createJob(), dependencies))
      .rejects.toHaveProperty("name", "WorkerJobCancelledError");
    expect(searchRepositories).not.toHaveBeenCalled();
    expect(dependencies.getInterestProfile).not.toHaveBeenCalled();
  });

  it("拒绝未知任务类型和无效 payload", async () => {
    await expect(executeJob({} as any, createJob({ type: "unknown" })))
      .rejects.toThrow("不支持的任务类型");

    await expect(executeJob({} as any, createJob({ payload: { limit: 0 } })))
      .rejects.toThrow();
  });

  it.each([true, false])("执行持久健康分析并复用既有 execution (env fallback %s)", async (allowEnvGitHubFallback) => {
    const db = {} as Db;
    const now = () => new Date("2026-12-04T00:00:00.000Z");
    const resolveUserGitHubToken = vi.fn().mockResolvedValue("synthetic-user-token");
    const runHealthAnalysis = vi.fn().mockResolvedValue({
      executionId: healthPayload.executionId,
      report: { reportId: "report-1" },
      reportPath: "",
    });

    await expect(executeJob(db, healthAnalysisJob(), {
      runHealthAnalysis, resolveUserGitHubToken, allowEnvGitHubFallback, now,
    })).resolves.toEqual({
      executionId: healthPayload.executionId,
      reportId: "report-1",
    });
    expect(resolveUserGitHubToken).toHaveBeenCalledExactlyOnceWith(db, 7, now());
    expect(runHealthAnalysis).toHaveBeenCalledWith(
      db,
      7,
      { repos: ["owner/repo"], analysisType: "health_report" },
      {},
      {
        executionId: healthPayload.executionId,
        resumeExecution: true,
        githubToken: "synthetic-user-token",
        allowEnvGitHubFallback,
        allowedRepos: [healthPayload.repoFullName],
        publicOnly: !allowEnvGitHubFallback,
      },
    );
  });

  it.each([null, "  "])("健康分析无有效用户凭据 (%s) 时进入 blocked_auth", async (token) => {
    const db = {} as Db;
    const now = () => new Date("2026-12-04T00:00:00.000Z");
    const runHealthAnalysis = vi.fn();
    const resolveUserGitHubToken = vi.fn().mockResolvedValue(token);
    mockBlockJobForAuth.mockClear();
    mockClaimNextJob.mockResolvedValueOnce(healthAnalysisJob());
    vi.stubEnv("GITHUB_TOKEN", "synthetic-server-token");
    let polls = 0;
    try {
      await runWorker(db, { workerId: "health-worker", allowEnvGitHubFallback: false }, () => polls++ > 0, {
        isUserActive: async () => true, resolveUserGitHubToken, runHealthAnalysis, now,
      });
      expect(resolveUserGitHubToken).toHaveBeenCalledExactlyOnceWith(db, 7, now());
      expect(runHealthAnalysis).not.toHaveBeenCalled();
      expect(mockBlockJobForAuth).toHaveBeenCalledExactlyOnceWith(
        db, 1, "health-worker", "缺少有效的用户 GitHub 凭据，请重新登录后重试", now(),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("执行持久图谱重建", async () => {
    const rebuildGraph = vi.fn().mockResolvedValue({
      similarityEdges: 3,
      dependencyEdges: 4,
      pooledRepos: 5,
      sbomBackfilled: 2,
    });
    const job = createJob({
      type: GRAPH_REBUILD_JOB,
      idempotencyKey: "graph:rebuild",
      payload: { requestedAt: "2026-07-29T00:00:00.000Z" },
    });

    await expect(executeJob({} as any, job, { rebuildGraph })).resolves.toEqual({
      similarityEdges: 3,
      dependencyEdges: 4,
      pooledRepos: 5,
      sbomBackfilled: 2,
    });
  });

  it("图谱重建任务把 jobId/workerId 传给 rebuild 依赖（lease 进度与提交复核）", async () => {
    const rebuildGraph = vi.fn().mockResolvedValue({
      similarityEdges: 0,
      dependencyEdges: 0,
      pooledRepos: 0,
      sbomBackfilled: 0,
    });
    const job = createJob({
      type: GRAPH_REBUILD_JOB,
      id: 42,
      idempotencyKey: "graph:rebuild",
      payload: { requestedAt: "2026-07-29T00:00:00.000Z" },
    });

    await executeJob({} as any, job, { rebuildGraph, workerId: "worker-a" });

    expect(rebuildGraph).toHaveBeenCalledTimes(1);
    const [dbArg, userIdArg, jobContext] = rebuildGraph.mock.calls[0];
    expect(dbArg).toBeDefined();
    expect(typeof userIdArg).toBe("number");
    expect(jobContext).toMatchObject({ jobId: 42, workerId: "worker-a", allowEnvFallback: true });
  });

  it("runWorker 在非法外呼配置上启动即失败（fail closed，不进入轮询）", async () => {
    const previous = process.env.GRAPH_DEPS_CONCURRENCY;
    process.env.GRAPH_DEPS_CONCURRENCY = "64";
    try {
      await expect(
        runWorker({} as any, { workerId: "w", pollIntervalMs: 1 }, () => true)
      ).rejects.toThrow(/GRAPH_DEPS_CONCURRENCY/);
    } finally {
      if (previous === undefined) {
        delete process.env.GRAPH_DEPS_CONCURRENCY;
      } else {
        process.env.GRAPH_DEPS_CONCURRENCY = previous;
      }
    }
  });

  it("内测图谱仅解析公开仓库的规范名与 SBOM", async () => {
    const getCanonical = vi.spyOn(GitHubClient.prototype, "getCanonicalFullNameDetailed");
    const getRepository = vi.spyOn(GitHubClient.prototype, "getRepository");
    const sbom = { sbom: { packages: [] } };
    const getSbom = vi.spyOn(GitHubClient.prototype, "getSbom").mockResolvedValue(sbom);
    const job = createJob({ type: GRAPH_REBUILD_JOB, payload: { requestedAt: "2026-08-18T00:00:00.000Z" } });
    await executeJob({} as Db, job, {
      allowEnvGitHubFallback: false,
      resolveUserGitHubToken: async () => "synthetic-user-token",
    });
    const { canonicalize, fetchSbom } = mockRebuildRepoGraph.mock.lastCall?.[2] as RebuildRepoGraphOptions;

    for (const isPrivate of [true, undefined, false]) {
      getCanonical.mockResolvedValueOnce({
        kind: "response", httpStatus: 200, body: { full_name: "owner/renamed", private: isPrivate }, retryAfterSeconds: null,
      });
      getRepository.mockResolvedValueOnce({ isPrivate } as Awaited<ReturnType<GitHubClient["getRepository"]>>);
      await expect(canonicalize!("owner/repo")).resolves.toMatchObject(isPrivate === false
        ? { status: "resolved", canonicalFullName: "owner/renamed" }
        : { status: "not_found", canonicalFullName: null });
      await expect(fetchSbom!("owner/repo")).resolves.toEqual(isPrivate === false ? sbom : null);
    }
    expect(getRepository).toHaveBeenCalledTimes(3);
    expect(getRepository).toHaveBeenCalledWith("owner", "repo");
    expect(getSbom).toHaveBeenCalledExactlyOnceWith("owner/repo");
  });

  it("429 失败时按服务端 Retry-After 推迟重试而不是固定 60s", async () => {
    const { GraphRateLimitedError, GRAPH_REBUILD_JOB } = await import("@devscope/db");
    mockClaimNextJob.mockReset();
    mockFailJob.mockReset().mockResolvedValue({ status: "retry_wait" });
    mockClaimNextJob
      .mockResolvedValueOnce(createJob({
        id: 7,
        type: GRAPH_REBUILD_JOB,
        idempotencyKey: "graph:rebuild",
        payload: { requestedAt: "2026-07-29T00:00:00.000Z" },
      }))
      .mockResolvedValue(null);

    let stopped = false;
    mockFailJob.mockImplementation(async () => {
      stopped = true;
      return { status: "retry_wait" };
    });
    const rebuildGraph = vi.fn().mockRejectedValue(new GraphRateLimitedError("deps.dev", 300));
    await runWorker({} as any, { workerId: "w1", pollIntervalMs: 1, leaseDurationMs: 300_000 }, () => stopped, {
      rebuildGraph,
      isUserActive: async () => true,
      workerId: "w1",
    });

    expect(mockFailJob).toHaveBeenCalledTimes(1);
    const retryOptions = mockFailJob.mock.calls[0][4];
    expect(retryOptions.retryDelayMs).toBeGreaterThanOrEqual(300_000);
  });

  it.each([GITHUB_TRENDING_SYNC_JOB, GITHUB_TRENDING_SCHEDULED_JOB])("%s 保存三个独立快照", async (type) => {
    const fetchTrending = vi.fn(async (period: "daily" | "weekly" | "monthly") => ({
      period,
      language: "all",
      sourceUrl: `https://github.com/trending?since=${period}`,
      entries: [{
        rank: 1,
        fullName: `owner/${period}`,
        url: `https://github.com/owner/${period}`,
        description: null,
        language: "TypeScript",
        stars: 10,
        forks: 1,
        starsInPeriod: 3,
      }],
    }));
    const saveTrendingSnapshot = vi.fn().mockResolvedValue({});
    const job = createJob({
      type,
      ...(type === GITHUB_TRENDING_SCHEDULED_JOB && {
        ownerUserId: null, principalKind: "system", principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY, source: "scheduled",
      }),
      idempotencyKey: "trending:github:all",
      payload: {
        requestedAt: "2026-08-17T00:00:00.000Z",
        snapshotDate: "2026-08-17",
        language: "all",
        periods: ["daily", "weekly", "monthly"],
      },
    });

    await expect(executeJob({} as any, job, {
      fetchTrending,
      saveTrendingSnapshot,
      now: () => new Date("2026-08-17T01:00:00.000Z"),
    })).resolves.toEqual({
      source: "github_trending",
      snapshots: 3,
      entries: 3,
    });

    expect(fetchTrending).toHaveBeenCalledTimes(3);
    expect(saveTrendingSnapshot).toHaveBeenCalledTimes(3);
    expect(saveTrendingSnapshot).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({
      period: "daily",
      snapshotDate: "2026-08-17",
    }));
  });

  it("repository identity backfill 将 worker lease authority 传给原子执行器", async () => {
    const runRepositoryIdentityBackfill = vi.fn().mockResolvedValue({
      outcome: "applied",
      updated: [],
      unresolved: [],
      conflicts: [],
    });
    const resolveRepositoryIdentity = vi.fn();
    const job = createJob({
      type: REPOSITORY_IDENTITY_BACKFILL_JOB,
      ownerUserId: null, principalKind: "system", principalKey: "system:maintenance", source: "maintenance",
      idempotencyKey: "repository:identity:backfill:v1",
      payload: {
        requestedAt: "2026-08-18T00:00:00.000Z",
        version: "v1",
      },
    });

    await expect(executeJob({} as any, job, {
      workerId: "worker-1",
      allowEnvGitHubFallback: false,
      runRepositoryIdentityBackfill,
      resolveRepositoryIdentity,
      now: () => new Date("2026-08-18T00:01:00.000Z"),
    })).resolves.toEqual({
      outcome: "applied",
      updated: [],
      unresolved: [],
      conflicts: [],
    });
    expect(runRepositoryIdentityBackfill).toHaveBeenCalledWith(
      expect.anything(),
      job,
      "worker-1",
      resolveRepositoryIdentity,
      new Date("2026-08-18T00:01:00.000Z"),
    );
  });

  it.each([
    { principalKind: "user" },
    { ownerUserId: 7 },
    { principalKey: SYSTEM_SCHEDULER_PRINCIPAL_KEY },
    { source: "scheduled" },
  ])("内测 backfill 在执行前拒绝不符合维护主体的任务 %j", async (overrides) => {
    const runRepositoryIdentityBackfill = vi.fn();
    const job = createJob({
      type: REPOSITORY_IDENTITY_BACKFILL_JOB,
      ownerUserId: null, principalKind: "system", principalKey: SYSTEM_MAINTENANCE_PRINCIPAL_KEY, source: "maintenance",
      payload: { requestedAt: "2026-08-18T00:00:00.000Z", version: "v1" },
      ...overrides,
    });
    await expect(executeJob({} as Db, job, {
      allowEnvGitHubFallback: false, workerId: "worker-1",
      runRepositoryIdentityBackfill, resolveRepositoryIdentity: vi.fn(),
    })).rejects.toThrow("维护任务主体无效");
    expect(runRepositoryIdentityBackfill).not.toHaveBeenCalled();
  });

  it("内测 backfill 缺少系统凭据时不会回退到 GITHUB_TOKEN", async () => {
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", "synthetic-legacy-token");
    const runRepositoryIdentityBackfill = vi.fn();
    const job = createJob({
      type: REPOSITORY_IDENTITY_BACKFILL_JOB,
      ownerUserId: null, principalKind: "system", principalKey: SYSTEM_MAINTENANCE_PRINCIPAL_KEY, source: "maintenance",
      payload: { requestedAt: "2026-08-18T00:00:00.000Z", version: "v1" },
    });
    await expect(executeJob({} as Db, job, {
      allowEnvGitHubFallback: false, workerId: "worker-1", runRepositoryIdentityBackfill,
    })).rejects.toThrow(GitHubCredentialRequiredError);
    expect(runRepositoryIdentityBackfill).not.toHaveBeenCalled();
  });

});

function createJob(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-07-16T00:00:00.000Z");
  return {
    id: 1,
    ownerUserId: 7,
    principalKind: "user",
    principalKey: "user:7",
    source: "manual",
    type: GITHUB_DISCOVERY_JOB,
    idempotencyKey: "radar:2026-07-16",
    payload: {
      requestedAt: now.toISOString(),
      query: "created:>=2026-07-09 stars:>=10 archived:false fork:false",
      limit: 20,
      sort: "stars",
      order: "desc",
    },
    result: null,
    status: "running",
    priority: 0,
    attempt: 1,
    maxAttempts: 3,
    availableAt: now,
    leaseOwner: "worker-1",
    leaseExpiresAt: new Date("2026-07-16T00:05:00.000Z"),
    lastError: null,
    startedAt: now,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as any;
}
