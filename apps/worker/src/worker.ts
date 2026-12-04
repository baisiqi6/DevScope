import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  blockJobForAuth,
  cancelRunningJob,
  claimNextJob,
  completeJob,
  failJob,
  GRAPH_REBUILD_JOB,
  graphRebuildJobPayloadSchema,
  GITHUB_DISCOVERY_JOB,
  GITHUB_DISCOVERY_SCHEDULED_JOB,
  GITHUB_TRENDING_SYNC_JOB,
  GITHUB_TRENDING_SCHEDULED_JOB,
  SYSTEM_MAINTENANCE_PRINCIPAL_KEY,
  SYSTEM_SCHEDULER_PRINCIPAL_KEY,
  getRadarInterestProfile,
  githubDiscoveryJobPayloadSchema,
  githubTrendingSyncJobPayloadSchema,
  GitHubCollector,
  GitHubCredentialDecryptError,
  HEALTH_ANALYSIS_JOB,
  healthAnalysisJobPayloadSchema,
  recoverExpiredJobs,
  REPOSITORY_IDENTITY_BACKFILL_JOB,
  EXTERNAL_RESOURCE_CONTENT_JOB,
  externalResourceContentJobPayloadSchema,
  externalResourceContents,
  externalResources,
  externalResourceSaves,
  ingestExternalResource,
  parseRepoFullName,
  repositoryIdentityBackfillJobPayloadSchema,
  executeRepositoryIdentityBackfill,
  rebuildRepoGraph,
  renewJobLease,
  runAgentWorkflow,
  saveGitHubTrendingSnapshot,
  saveSharedGitHubDiscoverySnapshot,
  pruneExpiredSharedDiscoverySnapshots,
  resolveActiveGitHubCredential,
  users,
  workflowExecutions,
  upsertRadarCandidate,
  assertJobLease,
  createJobProgressSink,
  classifyCanonicalizationResponse,
  fetchDepsDevOutcome,
  resolveExternalResolutionSettings,
  GraphRateLimitedError,
  type CanonicalizationOutcome,
  type Db,
  type GitHubSearchRepo,
  type Job,
  type RadarInterestProfile,
  type RebuildRepoGraphResult,
  type ResolveGitHubRepositoryIdentity,
  type UpsertRadarCandidateInput,
} from "@devscope/db";
import { GitHubClient } from "@devscope/shared";
import { fetchGitHubTrending } from "./github-trending";
import { scoreRadarCandidate } from "./radar-score";

export class WorkerJobAuthBlockedError extends Error {
  constructor(message = "GitHub credential required") {
    super(message);
    this.name = "WorkerJobAuthBlockedError";
  }
}

export class WorkerJobCancelledError extends Error {
  constructor() {
    super("User account is inactive");
    this.name = "WorkerJobCancelledError";
  }
}

interface WorkerGitHubOptions {
  credentialEncryptionKey?: string | Buffer;
  allowEnvGitHubFallback?: boolean;
}

interface GraphJobContext {
  jobId?: number;
  workerId?: string;
  githubToken?: string;
  allowEnvFallback?: boolean;
  assertAccess?: (db: Db) => Promise<void>;
}

export interface WorkerOptions extends WorkerGitHubOptions {
  workerId: string;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  recoveryIntervalMs?: number;
  retryDelayMs?: number;
}

export interface WorkerDependencies extends WorkerGitHubOptions {
  isUserActive?: (db: Db, userId: number) => Promise<boolean>;
  resolveUserGitHubToken?: (db: Db, userId: number, now: Date) => Promise<string | null>;
  resolveSystemGitHubToken?: () => string | undefined;
  saveSharedDiscoverySnapshot?: typeof saveSharedGitHubDiscoverySnapshot;
  pruneSharedDiscoverySnapshots?: typeof pruneExpiredSharedDiscoverySnapshots;
  searchRepositories?: (
    query: string,
    options: {
      limit: number;
      sort: "stars" | "forks" | "help-wanted-issues" | "updated";
      order: "asc" | "desc";
    },
    auth?: { token?: string; allowEnvFallback?: boolean },
  ) => Promise<GitHubSearchRepo[]>;
  upsertCandidate?: (
    db: Db,
    input: UpsertRadarCandidateInput
  ) => Promise<unknown>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  runHealthAnalysis?: typeof runAgentWorkflow;
  rebuildGraph?: (
    db: Db,
    userId: number,
    jobContext?: GraphJobContext
  ) => Promise<RebuildRepoGraphResult>;
  fetchTrending?: typeof fetchGitHubTrending;
  saveTrendingSnapshot?: typeof saveGitHubTrendingSnapshot;
  getInterestProfile?: (db: Db, userId: number) => Promise<RadarInterestProfile>;
  workerId?: string;
  resolveRepositoryIdentity?: ResolveGitHubRepositoryIdentity;
  runRepositoryIdentityBackfill?: typeof executeRepositoryIdentityBackfill;
  ingestExternalResource?: typeof ingestExternalResource;
  contentProcessingStaleMs?: number;
}

/**
 * 持续轮询任务队列，直到收到退出信号。
 */
export async function runWorker(
  db: Db,
  options: WorkerOptions,
  shouldStop: () => boolean,
  dependencies: WorkerDependencies = {}
): Promise<void> {
  // 外呼配置在启动时校验：非法值 fail closed，不进入轮询
  resolveExternalResolutionSettings(process.env);
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const leaseDurationMs = options.leaseDurationMs ?? 5 * 60_000;
  const recoveryIntervalMs = options.recoveryIntervalMs ?? 60_000;
  const sleep = dependencies.sleep ?? defaultSleep;
  const now = dependencies.now ?? (() => new Date());
  let lastRecoveryAt = 0;

  while (!shouldStop()) {
    const currentTime = now();
    if (currentTime.getTime() - lastRecoveryAt >= recoveryIntervalMs) {
      const recovered = await recoverExpiredJobs(db, currentTime);
      if (recovered > 0) {
        console.warn(`[Worker] 已回收 ${recovered} 个过期租约任务`);
      }
      lastRecoveryAt = currentTime.getTime();
    }

    const job = await claimNextJob(db, {
      workerId: options.workerId,
      leaseDurationMs,
      now: currentTime,
    });

    if (!job) {
      await sleep(pollIntervalMs);
      continue;
    }

    console.log(`[Worker] 开始任务 #${job.id} ${job.type}，第 ${job.attempt} 次尝试`);
    const stopLeaseHeartbeat = startLeaseHeartbeat(
      db,
      job.id,
      options.workerId,
      leaseDurationMs,
    );

    try {
      const result = await executeJob(db, job, {
        ...dependencies,
        credentialEncryptionKey: options.credentialEncryptionKey ?? dependencies.credentialEncryptionKey,
        allowEnvGitHubFallback: options.allowEnvGitHubFallback ?? dependencies.allowEnvGitHubFallback,
        workerId: options.workerId,
      });
      if (job.type !== REPOSITORY_IDENTITY_BACKFILL_JOB) {
        if (job.principalKind === "user") await requireActiveJobOwner(db, job, dependencies);
        await completeJob(db, job.id, options.workerId, result, now());
      }
      console.log(`[Worker] 完成任务 #${job.id} ${job.type}`);
    } catch (error) {
      try {
        if (error instanceof WorkerJobAuthBlockedError) {
          const blockedAt = now();
          await blockJobForAuth(db, job.id, options.workerId, error.message, blockedAt);
          await syncStoppedHealthExecution(db, job, "failed", error.message, blockedAt);
          continue;
        }
        if (error instanceof WorkerJobCancelledError) {
          const cancelledAt = now();
          await cancelRunningJob(db, job.id, options.workerId, error.message, cancelledAt);
          await syncStoppedHealthExecution(db, job, "cancelled", error.message, cancelledAt);
          continue;
        }
        // 429 的服务端 Retry-After 必须跨 attempt 生效，避免 60s 后立刻打满配额
        const retryDelayMs = error instanceof GraphRateLimitedError
          ? Math.max(options.retryDelayMs ?? 60_000, error.retryAfterSeconds * 1000)
          : options.retryDelayMs;
        const failed = await failJob(db, job.id, options.workerId, error, {
          retryDelayMs,
          now: now(),
        });
        console.error(
          `[Worker] 任务 #${job.id} ${job.type} 失败，状态 ${failed.status}:`,
          error
        );
      } catch (stateError) {
        // 租约可能已被其他 Worker 回收；不能让一次状态竞争终止整个轮询进程。
        console.error(
          `[Worker] 任务 #${job.id} 执行失败且无法写回状态，将等待租约恢复:`,
          stateError,
        );
      }
    } finally {
      stopLeaseHeartbeat();
    }
  }
}

async function syncStoppedHealthExecution(
  db: Db,
  job: Job,
  status: "failed" | "cancelled",
  reason: string,
  at: Date,
): Promise<void> {
  if (job.type !== HEALTH_ANALYSIS_JOB || job.ownerUserId === null || typeof db.update !== "function") return;
  const parsed = healthAnalysisJobPayloadSchema.safeParse(job.payload);
  if (!parsed.success) return;
  await db.update(workflowExecutions).set({
    status,
    error: status === "failed" ? reason : null,
    completedAt: at,
    updatedAt: at,
  }).where(and(
    eq(workflowExecutions.executionId, parsed.data.executionId),
    eq(workflowExecutions.userId, job.ownerUserId),
    inArray(workflowExecutions.status, ["pending", "running"]),
  ));
}

async function defaultIsUserActive(db: Db, userId: number): Promise<boolean> {
  const [user] = await db.select({ id: users.id }).from(users)
    .where(and(eq(users.id, userId), eq(users.accountStatus, "active"))).limit(1);
  return user !== undefined;
}

async function requireActiveJobOwner(db: Db, job: Job, dependencies: WorkerDependencies): Promise<number> {
  if (job.principalKind !== "user" || job.ownerUserId === null) {
    throw new Error(`用户任务主体无效: ${job.type}`);
  }
  if (!await (dependencies.isUserActive ?? defaultIsUserActive)(db, job.ownerUserId)) {
    throw new WorkerJobCancelledError();
  }
  return job.ownerUserId;
}

function requireSchedulerPrincipal(job: Job) {
  if (job.principalKind !== "system" || job.ownerUserId !== null ||
      job.principalKey !== SYSTEM_SCHEDULER_PRINCIPAL_KEY || job.source !== "scheduled") {
    throw new Error(`定时任务主体无效: ${job.type}`);
  }
}

async function resolveJobGitHubToken(
  db: Db,
  userId: number,
  now: Date,
  dependencies: WorkerDependencies,
  authBlockedMessage?: string,
): Promise<string | undefined> {
  const allowEnvFallback = dependencies.allowEnvGitHubFallback ?? true;
  let token: string | null | undefined;
  try {
    if (dependencies.resolveUserGitHubToken) {
      token = await dependencies.resolveUserGitHubToken(db, userId, now);
    } else if (dependencies.credentialEncryptionKey !== undefined) {
      const credential = await resolveActiveGitHubCredential(db, {
        userId, encryptionKey: dependencies.credentialEncryptionKey, now,
      });
      token = credential?.accessToken;
    } else if (allowEnvFallback) {
      token = process.env.GITHUB_TOKEN;
    }
  } catch (error) {
    if (error instanceof GitHubCredentialDecryptError) throw new WorkerJobAuthBlockedError(authBlockedMessage);
    throw error;
  }

  if (!token?.trim() && !allowEnvFallback) throw new WorkerJobAuthBlockedError(authBlockedMessage);
  return token || undefined;
}

function defaultSystemGitHubToken(allowEnvFallback: boolean): string | undefined {
  return process.env.SYSTEM_GITHUB_TOKEN || (allowEnvFallback ? process.env.GITHUB_TOKEN : undefined);
}

/**
 * 执行一条已领取任务；所有 payload 都必须先经过 schema 校验。
 */
export async function executeJob(
  db: Db,
  job: Job,
  dependencies: WorkerDependencies = {}
): Promise<Record<string, unknown>> {
  const now = dependencies.now ?? (() => new Date());
  const allowEnvFallback = dependencies.allowEnvGitHubFallback ?? true;

  if (job.type === HEALTH_ANALYSIS_JOB) {
    const userId = await requireActiveJobOwner(db, job, dependencies);
    const payload = healthAnalysisJobPayloadSchema.parse(job.payload);
    const githubToken = await resolveJobGitHubToken(
      db, userId, now(), dependencies, "缺少有效的用户 GitHub 凭据，请重新登录后重试",
    );
    const runHealthAnalysis = dependencies.runHealthAnalysis ?? runAgentWorkflow;
    const result = await runHealthAnalysis(
      db,
      userId,
      { repos: [payload.repoFullName], analysisType: "health_report" },
      {},
      {
        executionId: payload.executionId,
        resumeExecution: true,
        githubToken,
        allowEnvGitHubFallback: allowEnvFallback,
        allowedRepos: [payload.repoFullName],
        publicOnly: !allowEnvFallback,
      },
    );
    return {
      executionId: result.executionId,
      reportId: result.report.reportId,
    };
  }

  if (job.type === GRAPH_REBUILD_JOB) {
    graphRebuildJobPayloadSchema.parse(job.payload);
    const userId = await requireActiveJobOwner(db, job, dependencies);
    const githubToken = await resolveJobGitHubToken(db, userId, now(), dependencies);
    const rebuildGraph = dependencies.rebuildGraph ?? defaultRebuildGraph;
    const result = await rebuildGraph(db, userId, {
      jobId: job.id,
      workerId: dependencies.workerId,
      githubToken,
      allowEnvFallback,
      ...(!allowEnvFallback && {
        assertAccess: async (executor: Db) => {
          await requireActiveJobOwner(executor, job, dependencies);
          await resolveJobGitHubToken(executor, userId, now(), dependencies);
        },
      }),
    });
    return { ...result };
  }

  if (job.type === GITHUB_TRENDING_SYNC_JOB || job.type === GITHUB_TRENDING_SCHEDULED_JOB) {
    const scheduled = job.type === GITHUB_TRENDING_SCHEDULED_JOB;
    if (scheduled) requireSchedulerPrincipal(job);
    else await requireActiveJobOwner(db, job, dependencies);
    const payload = githubTrendingSyncJobPayloadSchema.parse(job.payload);
    const fetchTrending = dependencies.fetchTrending ?? fetchGitHubTrending;
    const saveTrendingSnapshot = dependencies.saveTrendingSnapshot ?? saveGitHubTrendingSnapshot;
    let entries = 0;

    for (const period of payload.periods) {
      const result = await fetchTrending(period, payload.language);
      if (!scheduled) await requireActiveJobOwner(db, job, dependencies);
      await saveTrendingSnapshot(db, {
        period,
        language: payload.language,
        snapshotDate: payload.snapshotDate,
        sourceUrl: result.sourceUrl,
        fetchedAt: now(),
        entries: result.entries,
      });
      entries += result.entries.length;
    }

    return {
      source: "github_trending",
      snapshots: payload.periods.length,
      entries,
    };
  }

  if (job.type === REPOSITORY_IDENTITY_BACKFILL_JOB) {
    if (!allowEnvFallback && (
      job.principalKind !== "system" || job.ownerUserId !== null ||
      job.principalKey !== SYSTEM_MAINTENANCE_PRINCIPAL_KEY || job.source !== "maintenance"
    )) {
      throw new Error(`维护任务主体无效: ${job.type}`);
    }
    repositoryIdentityBackfillJobPayloadSchema.parse(job.payload);
    if (!dependencies.workerId) {
      throw new Error("Repository identity backfill 缺少 workerId");
    }
    const runBackfill = dependencies.runRepositoryIdentityBackfill
      ?? executeRepositoryIdentityBackfill;
    const resolveIdentity = dependencies.resolveRepositoryIdentity
      ?? createDefaultRepositoryIdentityResolver(
        (dependencies.resolveSystemGitHubToken ?? defaultSystemGitHubToken)(allowEnvFallback),
        { allowEnvFallback },
      );
    return runBackfill(
      db,
      job,
      dependencies.workerId,
      resolveIdentity,
      now(),
    );
  }

  if (job.type === EXTERNAL_RESOURCE_CONTENT_JOB) {
    const userId = await requireActiveJobOwner(db, job, dependencies);
    const payload = externalResourceContentJobPayloadSchema.parse(job.payload);
    if (!dependencies.workerId) throw new Error("正文采集任务缺少 workerId");
    const ingest = dependencies.ingestExternalResource ?? ingestExternalResource;
    const resourceResult = await processExternalResourceContent(db, userId, job.id, dependencies.workerId, payload.resourceId, ingest, now, dependencies.contentProcessingStaleMs);
    return resourceResult;
  }

  if (job.type === GITHUB_DISCOVERY_SCHEDULED_JOB) {
    requireSchedulerPrincipal(job);
    const payload = githubDiscoveryJobPayloadSchema.parse(job.payload);
    const searchRepositories = dependencies.searchRepositories ?? defaultSearchRepositories;
    const token = (dependencies.resolveSystemGitHubToken ?? defaultSystemGitHubToken)(allowEnvFallback);
    const query = `${payload.query} is:public`;
    const repositories = await searchRepositories(query, {
      limit: payload.limit,
      sort: payload.sort,
      order: payload.order,
    }, { token, allowEnvFallback });
    const fetchedAt = now();
    const entries = repositories.filter((repository) => repository.fullName?.includes("/"))
      .map(({ createdAt, updatedAt, pushedAt, ...repository }, index) => ({
        ...repository,
        rank: index + 1,
        evidence: {
          createdAt: createdAt.toISOString(),
          updatedAt: updatedAt.toISOString(),
          pushedAt: pushedAt.toISOString(),
        },
      }));

    // Batch A 的快照接口要求非空条目。
    const saveSnapshot = dependencies.saveSharedDiscoverySnapshot ?? saveSharedGitHubDiscoverySnapshot;
    const saved = entries.length === 0 ? null : await saveSnapshot(db, {
      source: "github_search",
      snapshotDate: (payload.requestedAt ?? fetchedAt.toISOString()).slice(0, 10),
      query,
      fetchedAt,
      entries,
    });
    const prune = dependencies.pruneSharedDiscoverySnapshots ?? pruneExpiredSharedDiscoverySnapshots;
    await prune(db, { retentionDays: 90, now: fetchedAt });
    return { source: "github_search", query, discovered: repositories.length, entries: saved?.entries.length ?? 0 };
  }

  if (job.type !== GITHUB_DISCOVERY_JOB) {
    throw new Error(`不支持的任务类型: ${job.type}`);
  }

  const payload = githubDiscoveryJobPayloadSchema.parse(job.payload);
  const searchRepositories = dependencies.searchRepositories ?? defaultSearchRepositories;
  const upsertCandidate = dependencies.upsertCandidate ?? upsertRadarCandidate;
  const getInterestProfile = dependencies.getInterestProfile ?? getRadarInterestProfile;
  const userId = await requireActiveJobOwner(db, job, dependencies);
  const token = await resolveJobGitHubToken(db, userId, now(), dependencies);
  const interestProfile = await getInterestProfile(db, userId);
  const query = allowEnvFallback ? payload.query : `${payload.query} is:public`;
  const repositories = await searchRepositories(query, {
    limit: payload.limit,
    sort: payload.sort,
    order: payload.order,
  }, { token, allowEnvFallback });

  await requireActiveJobOwner(db, job, dependencies);
  if (!allowEnvFallback) await resolveJobGitHubToken(db, userId, now(), dependencies);
  let upserted = 0;

  for (const repository of repositories) {
    if (!repository.fullName?.includes("/")) {
      continue;
    }

    const observedAt = now();
    const score = scoreRadarCandidate(repository, interestProfile, observedAt);
    await upsertCandidate(db, {
      userId,
      githubRepoId: repository.githubRepoId,
      fullName: repository.fullName,
      owner: repository.owner,
      name: repository.name,
      description: repository.description,
      language: repository.language,
      stars: repository.stars,
      forks: repository.forks,
      openIssues: repository.openIssues,
      source: "github_search",
      deterministicScore: score.total,
      scoreBreakdown: score.breakdown,
      evidence: {
        query: payload.query,
        topics: repository.topics,
        createdAt: repository.createdAt.toISOString(),
        updatedAt: repository.updatedAt.toISOString(),
        pushedAt: repository.pushedAt.toISOString(),
        observedAt: observedAt.toISOString(),
        interestProfile: {
          totalRepositories: interestProfile.totalRepositories,
          matchedLanguage: repository.language?.toLowerCase() ?? null,
        },
      },
      observedAt,
    });
    upserted += 1;
  }

  return {
    source: "github_search",
    query: payload.query,
    discovered: repositories.length,
    upserted,
  };
}

export async function processExternalResourceContent(
  db: Db,
  userId: number,
  jobId: number,
  workerId: string,
  resourceId: number,
  ingest: typeof ingestExternalResource,
  now: () => Date,
  staleAfterMs = 10 * 60_000,
): Promise<Record<string, unknown>> {
  const claim = await db.transaction(async (tx) => {
    await assertJobLease(tx as unknown as Db, jobId, workerId, now());
    const [resource] = await tx.select({
      id: externalResources.id,
      url: externalResources.url,
      userId: externalResources.userId,
      ingestionMode: externalResources.ingestionMode,
      contentStatus: externalResources.contentStatus,
      contentProcessingJobId: externalResources.contentProcessingJobId,
      contentProcessingStartedAt: externalResources.contentProcessingStartedAt,
    }).from(externalResources).where(eq(externalResources.id, resourceId)).limit(1).for("update");
    if (!resource || resource.userId !== userId) throw new Error("外部资源不存在或无权访问");
    if (resource.ingestionMode !== "content") throw new Error("外部资源未显式启用正文采集");
    const [saved] = await tx.select({ resourceId: externalResourceSaves.resourceId })
      .from(externalResourceSaves)
      .where(and(eq(externalResourceSaves.userId, userId), eq(externalResourceSaves.resourceId, resourceId))).limit(1);
    if (!saved) throw new Error("外部资源未被当前用户收藏");
    if (resource.contentStatus === "completed") return { status: "already_completed" as const };
    const currentTime = now();
    if (resource.contentStatus === "processing" && resource.contentProcessingStartedAt &&
      currentTime.getTime() - resource.contentProcessingStartedAt.getTime() < staleAfterMs) {
      throw new Error("外部资源正文正在由其他任务处理");
    }
    const [claimed] = await tx.update(externalResources)
      .set({ contentStatus: "processing", contentProcessingJobId: jobId, contentProcessingStartedAt: currentTime, contentError: null, updatedAt: currentTime })
      .where(eq(externalResources.id, resourceId)).returning({ id: externalResources.id });
    if (!claimed) throw new Error("外部资源正文 claim 失败");
    return { status: "claimed" as const, url: resource.url };
  });
  if (claim.status === "already_completed") return { status: "already_completed", resourceId };
  const result = await ingest(claim.url);
  if (result.status === "failure") {
    await db.transaction(async (tx) => {
      await assertJobLease(tx as unknown as Db, jobId, workerId, now());
      const [updated] = await tx.update(externalResources).set({ contentStatus: "failed", contentError: `${result.errorKind}: ${result.error}`.slice(0, 1000), contentProcessingJobId: null, contentProcessingStartedAt: null, updatedAt: now() })
        .where(and(eq(externalResources.id, resourceId), eq(externalResources.contentProcessingJobId, jobId), eq(externalResources.contentStatus, "processing"))).returning({ id: externalResources.id });
      if (!updated) throw new Error("正文失败写回时 claim 已失效");
    });
    throw new Error(`正文采集失败（${result.errorKind}）`);
  }
  const contentHash = createHash("sha256").update(result.text).digest("hex");
  await db.transaction(async (tx) => {
    await assertJobLease(tx as unknown as Db, jobId, workerId, now());
    await tx.insert(externalResourceContents).values({
      resourceId,
      userId,
      contentType: result.contentType,
      contentText: result.text,
      byteLength: result.bytes,
      contentHash,
      finalUrl: result.finalUrl,
      fetchedAt: now(),
      parserVersion: "external-resource-ingestion-v1",
    }).onConflictDoUpdate({
      target: externalResourceContents.resourceId,
      set: {
        contentType: result.contentType,
        contentText: result.text,
        byteLength: result.bytes,
        contentHash,
        finalUrl: result.finalUrl,
        fetchedAt: now(),
        parserVersion: "external-resource-ingestion-v1",
        userId,
      },
    });
    await assertJobLease(tx as unknown as Db, jobId, workerId, now());
    const [updated] = await tx.update(externalResources).set({ contentStatus: "completed", contentFetchedAt: now(), contentError: null, contentProcessingJobId: null, contentProcessingStartedAt: null, updatedAt: now() }).where(and(eq(externalResources.id, resourceId), eq(externalResources.contentProcessingJobId, jobId), eq(externalResources.contentStatus, "processing"))).returning({ id: externalResources.id });
    if (!updated) throw new Error("正文成功写回时 claim 已失效");
  });
  return { status: "completed", resourceId, contentType: result.contentType, bytes: result.bytes };
}

function startLeaseHeartbeat(
  db: Db,
  jobId: number,
  workerId: string,
  leaseDurationMs: number,
): () => void {
  const intervalMs = Math.max(1_000, Math.floor(leaseDurationMs / 3));
  const timer = setInterval(() => {
    void renewJobLease(db, jobId, workerId, leaseDurationMs).catch((error) => {
      console.error(`[Worker] 任务 #${jobId} 续租失败:`, error);
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

async function defaultRebuildGraph(
  db: Db,
  userId: number,
  jobContext?: GraphJobContext
): Promise<RebuildRepoGraphResult> {
  // 非法外呼配置在任务开始时 fail closed，不静默使用默认值
  const settings = resolveExternalResolutionSettings(process.env);
  const allowEnvFallback = jobContext?.allowEnvFallback ?? true;
  const github = new GitHubClient(jobContext?.githubToken, { allowEnvFallback });
  const progress = jobContext?.jobId && jobContext?.workerId
    ? createJobProgressSink(db, jobContext.jobId, jobContext.workerId)
    : undefined;
  const assertLease = async (executor = db) => {
    await jobContext?.assertAccess?.(executor);
    if (jobContext?.jobId && jobContext.workerId) {
      await assertJobLease(executor, jobContext.jobId, jobContext.workerId);
    }
  };

  const result = await rebuildRepoGraph(db, userId, {
    resolveMapping: (system, packageName, packageVersion) =>
      fetchDepsDevOutcome(system, packageName, packageVersion, settings),
    canonicalize: (fullName) =>
      canonicalizeViaGitHub(github, fullName, settings.githubTimeoutMs, allowEnvFallback),
    fetchSbom: async (fullName) => {
      if (!allowEnvFallback) {
        const { owner, repo } = parseRepoFullName(fullName);
        if ((await github.getRepository(owner, repo)).isPrivate !== false) return null;
      }
      return github.getSbom(fullName);
    },
    settings,
    progress,
    assertLease,
  });

  // Phase C：旧 shadow compare 已随 legacy writer 退役；观察窗口由
  // recomputeDependencyEdges 提交后的冻结基线单向包含比较守护（drift 即抛错）。
  return result;
}

async function canonicalizeViaGitHub(
  github: GitHubClient,
  fullName: string,
  timeoutMs: number,
  allowEnvFallback: boolean,
): Promise<CanonicalizationOutcome> {
  const fetched = await github.getCanonicalFullNameDetailed(fullName, timeoutMs);
  if (fetched.kind === "timeout") {
    return { status: "error", canonicalFullName: null, retryAfterSeconds: null, errorSummary: "timeout" };
  }
  if (fetched.kind === "network_error") {
    return { status: "error", canonicalFullName: null, retryAfterSeconds: null, errorSummary: "network_error" };
  }
  if (!allowEnvFallback && fetched.httpStatus === 200 &&
      (fetched.body as { private?: unknown } | null)?.private !== false) {
    return { status: "not_found", canonicalFullName: null, retryAfterSeconds: null, errorSummary: null };
  }
  return classifyCanonicalizationResponse(
    fetched.httpStatus,
    fetched.body,
    fetched.retryAfterSeconds
  );
}

async function defaultSearchRepositories(
  query: string,
  options: {
    limit: number;
    sort: "stars" | "forks" | "help-wanted-issues" | "updated";
    order: "asc" | "desc";
  },
  auth?: { token?: string; allowEnvFallback?: boolean },
): Promise<GitHubSearchRepo[]> {
  return new GitHubCollector(auth?.token, { allowEnvFallback: auth?.allowEnvFallback })
    .searchRepositories(query, options);
}

function createDefaultRepositoryIdentityResolver(
  token: string | undefined,
  options: { allowEnvFallback: boolean },
): ResolveGitHubRepositoryIdentity {
  const github = new GitHubCollector(token, options);
  return async (fullName) => {
    const [owner, repo] = fullName.split("/");
    try {
      const repository = await github.getRepository(owner, repo);
      return {
        githubRepositoryId: repository.githubRepositoryId,
        fullName: repository.fullName,
      };
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        return null;
      }
      throw error;
    }
  };
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
