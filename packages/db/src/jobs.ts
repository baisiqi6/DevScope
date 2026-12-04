/**
 * 持久任务队列操作。
 *
 * PostgreSQL 同时承担任务存储和并发租约，不引入额外队列服务。
 */

import { and, asc, desc, eq, gte, inArray, lt, lte } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./index";
import { jobs, type Job, type JobSource } from "./schema";
import { GraphLeaseLostError } from "./deps-cache";

export const HEALTH_ANALYSIS_JOB = "analysis.health";
export const GRAPH_REBUILD_JOB = "graph.rebuild";
export const GITHUB_DISCOVERY_JOB = "radar.discover.github";
export const GITHUB_TRENDING_SYNC_JOB = "trending.sync.github";
export const GITHUB_DISCOVERY_SCHEDULED_JOB = "radar.discover.github.scheduled";
export const GITHUB_TRENDING_SCHEDULED_JOB = "trending.sync.github.scheduled";
export const SYSTEM_SCHEDULER_PRINCIPAL_KEY = "system:scheduler";
export const SYSTEM_MAINTENANCE_PRINCIPAL_KEY = "system:maintenance";
export const REPOSITORY_IDENTITY_BACKFILL_JOB = "repository.identity.backfill";
export const EXTERNAL_RESOURCE_CONTENT_JOB = "external-resource.content";

export function userJobPrincipalKey(userId: number): string {
  return `user:${userId}`;
}

export const healthAnalysisJobPayloadSchema = z.object({
  executionId: z.string().uuid(),
  repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
});

export const graphRebuildJobPayloadSchema = z.object({
  requestedAt: z.string().datetime(),
});

export const githubTrendingSyncJobPayloadSchema = z.object({
  requestedAt: z.string().datetime(),
  snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  language: z.string().regex(/^(all|[a-z0-9+.#-]+)$/).default("all"),
  periods: z.array(z.enum(["daily", "weekly", "monthly"]))
    .min(1)
    .default(["daily", "weekly", "monthly"]),
});

export const githubTrendingSyncJobResultSchema = z.object({
  source: z.literal("github_trending"),
  snapshots: z.number().int().nonnegative(),
  entries: z.number().int().nonnegative(),
});

export const githubDiscoveryJobPayloadSchema = z.object({
  requestedAt: z.string().datetime().optional(),
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(100).default(20),
  sort: z.enum(["stars", "forks", "help-wanted-issues", "updated"]).default("stars"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export const githubDiscoveryJobResultSchema = z.object({
  source: z.literal("github_search"),
  query: z.string(),
  discovered: z.number().int().nonnegative(),
  upserted: z.number().int().nonnegative(),
});

export function createGithubDiscoveryJobPayload(requestedAt: Date) {
  const createdSince = new Date(requestedAt.getTime() - 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return githubDiscoveryJobPayloadSchema.parse({
    requestedAt: requestedAt.toISOString(),
    query: `created:>=${createdSince} stars:>=10 archived:false fork:false`,
    limit: 20,
    sort: "stars",
    order: "desc",
  });
}

export function healthAnalysisJobKey(repoFullName: string): string {
  return `analysis:health:${repoFullName.toLowerCase()}`;
}

export const GRAPH_REBUILD_JOB_KEY = "graph:rebuild";
export const GITHUB_DISCOVERY_JOB_KEY = "radar:github:new:7d";
export const GITHUB_TRENDING_SYNC_JOB_KEY = "trending:github:all";

export const repositoryIdentityBackfillJobPayloadSchema = z.object({
  requestedAt: z.string().datetime(),
  version: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9._-]+$/),
});

export const externalResourceContentJobPayloadSchema = z.object({
  resourceId: z.number().int().positive(),
});

export function externalResourceContentJobKey(resourceId: number): string {
  return `external-resource:content:${resourceId}`;
}

export async function enqueueExternalResourceContentJob(
  db: JobStore,
  input: { userId: number; resourceId: number; requestedAt?: Date },
): Promise<EnqueueRestartableJobResult> {
  // Owner/save/ingestionMode=content 校验在 Worker 领取任务时执行；JobStore
  // 只负责最小 payload 与幂等入队，避免把资源表查询耦合进通用队列 helper。
  const requestedAt = input.requestedAt ?? new Date();
  const payload = externalResourceContentJobPayloadSchema.parse({ resourceId: input.resourceId });
  return enqueueRestartableJob(db, {
    userId: input.userId,
    type: EXTERNAL_RESOURCE_CONTENT_JOB,
    idempotencyKey: externalResourceContentJobKey(input.resourceId),
    payload,
    maxAttempts: 3,
    availableAt: requestedAt,
  });
}

export const repositoryIdentityBackfillJobResultSchema = z.object({
  outcome: z.enum(["applied", "blocked"]),
  updated: z.array(z.object({
    repositoryId: z.number().int().positive(),
    previousFullName: z.string(),
    fullName: z.string(),
    githubRepositoryId: z.string().regex(/^[1-9]\d*$/),
  })),
  unresolved: z.array(z.object({
    repositoryId: z.number().int().positive(),
    fullName: z.string(),
  })),
  conflicts: z.array(z.record(z.unknown())),
});

type JobStore = Pick<Db, "insert" | "update" | "select">;

type JobPrincipalInput =
  | { userId: number; principalKind?: "user"; source?: JobSource }
  | { principalKind: "system"; principalKey: string; ownerUserId?: null; source?: JobSource };

export type EnqueueJobInput = JobPrincipalInput & {
  type: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  availableAt?: Date;
};

function resolveJobPrincipal(input: JobPrincipalInput): Pick<Job, "ownerUserId" | "principalKind" | "principalKey" | "source"> {
  if (input.principalKind === "system") {
    if (!input.principalKey.startsWith("system:") || !input.principalKey.slice("system:".length).trim()) {
      throw new Error("系统任务主体键必须使用 system: 前缀并包含主体名称");
    }
    return {
      ownerUserId: null,
      principalKind: "system",
      principalKey: input.principalKey,
      source: input.source ?? "scheduled",
    };
  }
  return {
    ownerUserId: input.userId,
    principalKind: "user",
    principalKey: userJobPrincipalKey(input.userId),
    source: input.source ?? "manual",
  };
}

const jobIdempotencyTarget = [jobs.principalKey, jobs.type, jobs.idempotencyKey];

export interface ClaimJobOptions {
  workerId: string;
  leaseDurationMs?: number;
  now?: Date;
}

export interface FailJobOptions {
  retryDelayMs?: number;
  now?: Date;
}

export interface EnqueueRestartableJobResult {
  job: Job;
  /** true 表示本次创建或把终态任务重新排队；false 表示已有活跃任务 */
  enqueued: boolean;
}

export interface EnqueueRepositoryIdentityBackfillInput {
  userId?: number;
  version: string;
  requestedAt?: Date;
}

/**
 * 创建不可重置的一次性 repository identity backfill。
 * 部分唯一索引使不同 version 也只能有一个全局 active run。
 */
export async function enqueueRepositoryIdentityBackfillJob(
  db: JobStore,
  input: EnqueueRepositoryIdentityBackfillInput,
): Promise<EnqueueRestartableJobResult> {
  const requestedAt = input.requestedAt ?? new Date();
  const payload = repositoryIdentityBackfillJobPayloadSchema.parse({
    requestedAt: requestedAt.toISOString(),
    version: input.version,
  });
  const idempotencyKey = `repository:identity:backfill:${payload.version}`;
  const activeStatuses: Job["status"][] = ["queued", "running", "retry_wait"];
  // 0019 保留历史回填任务的用户主体，迁移前已用过的版本也不能重新执行。
  const [legacyVersion] = await db.select().from(jobs).where(and(
    eq(jobs.principalKind, "user"),
    eq(jobs.type, REPOSITORY_IDENTITY_BACKFILL_JOB),
    eq(jobs.idempotencyKey, idempotencyKey),
  )).orderBy(desc(jobs.createdAt)).limit(1);
  if (legacyVersion) {
    if (activeStatuses.includes(legacyVersion.status)) {
      return { job: legacyVersion, enqueued: false };
    }
    throw new RepositoryIdentityBackfillVersionUsedError(payload.version, legacyVersion.status);
  }

  const [created] = await db
    .insert(jobs)
    .values({
      ownerUserId: null,
      principalKind: "system",
      principalKey: SYSTEM_MAINTENANCE_PRINCIPAL_KEY,
      source: "maintenance",
      type: REPOSITORY_IDENTITY_BACKFILL_JOB,
      idempotencyKey,
      payload: input.userId === undefined ? payload : { ...payload, requestedByUserId: input.userId },
      maxAttempts: 3,
      availableAt: requestedAt,
    })
    .onConflictDoNothing()
    .returning();

  if (created) {
    return { job: created, enqueued: true };
  }

  const [active] = await db
    .select()
    .from(jobs)
    .where(and(
      eq(jobs.type, REPOSITORY_IDENTITY_BACKFILL_JOB),
      inArray(jobs.status, activeStatuses),
    ))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  if (active) {
    return { job: active, enqueued: false };
  }

  const existingVersion = await getJobByPrincipalKey(
    db, SYSTEM_MAINTENANCE_PRINCIPAL_KEY, REPOSITORY_IDENTITY_BACKFILL_JOB, idempotencyKey,
  );
  if (existingVersion) {
    throw new RepositoryIdentityBackfillVersionUsedError(
      payload.version,
      existingVersion.status,
    );
  }

  throw new Error("Repository identity backfill 冲突后无法读取 active job");
}

export class RepositoryIdentityBackfillVersionUsedError extends Error {
  readonly code = "REPOSITORY_IDENTITY_BACKFILL_VERSION_USED";

  constructor(version: string, status: Job["status"]) {
    super(
      `Repository identity backfill version ${version} is already ${status}; use a new version`,
    );
    this.name = "RepositoryIdentityBackfillVersionUsedError";
  }
}

export async function enqueueJob(db: JobStore, input: EnqueueJobInput): Promise<Job> {
  const principal = resolveJobPrincipal(input);
  const [created] = await db
    .insert(jobs)
    .values({
      ...principal,
      type: input.type,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload ?? {},
      priority: input.priority ?? 0,
      maxAttempts: input.maxAttempts ?? 3,
      availableAt: input.availableAt ?? new Date(),
    })
    .onConflictDoNothing({
      target: jobIdempotencyTarget,
    })
    .returning();

  if (created) {
    return created;
  }

  const existing = await getJobByPrincipalKey(db, principal.principalKey, input.type, input.idempotencyKey);

  if (!existing) {
    throw new Error("幂等任务已存在但无法读取");
  }

  return existing;
}

/**
 * 为同一资源只保留一个活跃任务；已有终态任务时复用该行并重新排队。
 * 适用于用户可重复触发、但同一时刻只能执行一次的长任务。
 */
export async function enqueueRestartableJob(
  db: JobStore,
  input: EnqueueJobInput
): Promise<EnqueueRestartableJobResult> {
  const now = new Date();
  const principal = resolveJobPrincipal(input);
  const values = {
    ...principal,
    type: input.type,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload ?? {},
    priority: input.priority ?? 0,
    maxAttempts: input.maxAttempts ?? 3,
    availableAt: input.availableAt ?? now,
  };
  const [created] = await db
    .insert(jobs)
    .values(values)
    .onConflictDoNothing({ target: jobIdempotencyTarget })
    .returning();

  if (created) {
    return { job: created, enqueued: true };
  }

  const [restarted] = await db
    .update(jobs)
    .set({
      ...values,
      status: "queued",
      attempt: 0,
      result: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(jobs.principalKey, principal.principalKey),
        eq(jobs.type, input.type),
        eq(jobs.idempotencyKey, input.idempotencyKey),
        inArray(jobs.status, ["succeeded", "dead", "cancelled", "blocked_auth"])
      )
    )
    .returning();

  if (restarted) {
    return { job: restarted, enqueued: true };
  }

  const existing = await getJobByPrincipalKey(db, principal.principalKey, input.type, input.idempotencyKey);

  if (!existing) {
    throw new Error("幂等任务冲突后无法读取");
  }

  return { job: existing, enqueued: false };
}

export async function getJobByIdempotencyKey(
  db: JobStore,
  userId: number,
  idempotencyKey: string,
  type?: string,
): Promise<Job | null> {
  return findJobByIdempotencyKey(db, userJobPrincipalKey(userId), idempotencyKey, type);
}

export async function getJobByPrincipalKey(
  db: Pick<Db, "select">,
  principalKey: string,
  type: string,
  idempotencyKey: string,
): Promise<Job | null> {
  return findJobByIdempotencyKey(db, principalKey, idempotencyKey, type);
}

async function findJobByIdempotencyKey(
  db: Pick<Db, "select">,
  principalKey: string,
  idempotencyKey: string,
  type?: string,
): Promise<Job | null> {
  const [job] = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.principalKey, principalKey),
        type === undefined ? undefined : eq(jobs.type, type),
        eq(jobs.idempotencyKey, idempotencyKey),
      )
    )
    .limit(1);

  return job ?? null;
}

export async function getLatestRepositoryIdentityBackfillJob(
  db: Pick<Db, "select">,
): Promise<Job | null> {
  const [job] = await db
    .select()
    .from(jobs)
    .where(eq(jobs.type, REPOSITORY_IDENTITY_BACKFILL_JOB))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  return job ?? null;
}


/**
 * 领取下一条可执行任务。
 *
 * `FOR UPDATE SKIP LOCKED` 允许多个 Worker 并发轮询而不重复领取。
 */
export async function claimNextJob(
  db: Db,
  options: ClaimJobOptions
): Promise<Job | null> {
  const now = options.now ?? new Date();
  const leaseDurationMs = options.leaseDurationMs ?? 5 * 60 * 1000;
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);

  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, ["queued", "retry_wait"]),
          lte(jobs.availableAt, now),
          lt(jobs.attempt, jobs.maxAttempts)
        )
      )
      .orderBy(desc(jobs.priority), asc(jobs.availableAt), asc(jobs.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });

    if (!candidate) {
      return null;
    }

    const [claimed] = await tx
      .update(jobs)
      .set({
        status: "running",
        attempt: candidate.attempt + 1,
        leaseOwner: options.workerId,
        leaseExpiresAt,
        startedAt: candidate.startedAt ?? now,
        updatedAt: now,
      })
      .where(eq(jobs.id, candidate.id))
      .returning();

    return claimed ?? null;
  });
}

/**
 * 将当前 Worker 持有的任务标记为成功。
 */
export async function completeJob(
  db: Db,
  jobId: number,
  workerId: string,
  result: Record<string, unknown> = {},
  now: Date = new Date()
): Promise<Job> {
  const [completed] = await db
    .update(jobs)
    .set({
      status: "succeeded",
      result,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.status, "running"),
        eq(jobs.leaseOwner, workerId)
      )
    )
    .returning();

  if (!completed) {
    throw new Error(`任务 ${jobId} 已失去租约，不能标记成功`);
  }

  return completed;
}

export async function blockJobForAuth(
  db: Pick<Db, "update">,
  jobId: number,
  workerId: string,
  reason: string,
  now = new Date(),
): Promise<Job> {
  return finishRunningJob(db, jobId, workerId, "blocked_auth", reason, now);
}

export async function cancelRunningJob(
  db: Pick<Db, "update">,
  jobId: number,
  workerId: string,
  reason: string,
  now = new Date(),
): Promise<Job> {
  return finishRunningJob(db, jobId, workerId, "cancelled", reason, now);
}

async function finishRunningJob(
  db: Pick<Db, "update">,
  jobId: number,
  workerId: string,
  status: "blocked_auth" | "cancelled",
  reason: string,
  now: Date,
): Promise<Job> {
  const [job] = await db.update(jobs).set({
    status,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: reason,
    completedAt: now,
    updatedAt: now,
  }).where(and(
    eq(jobs.id, jobId),
    eq(jobs.status, "running"),
    eq(jobs.leaseOwner, workerId),
    gte(jobs.leaseExpiresAt, now),
  )).returning();

  if (!job) {
    throw new GraphLeaseLostError(`任务 ${jobId} 已失去租约，不能标记为 ${status}`);
  }
  return job;
}

export async function cancelUserPendingJobs(
  db: Pick<Db, "update">,
  userId: number,
  reason: string,
  now = new Date(),
): Promise<number> {
  const cancelled = await db.update(jobs).set({
    status: "cancelled",
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: reason,
    completedAt: now,
    updatedAt: now,
  }).where(and(
    eq(jobs.ownerUserId, userId),
    eq(jobs.principalKind, "user"),
    inArray(jobs.status, ["queued", "retry_wait"]),
  )).returning({ id: jobs.id });

  return cancelled.length;
}

/** 为仍由当前 Worker 持有的运行中任务延长租约。 */
export async function renewJobLease(
  db: Db,
  jobId: number,
  workerId: string,
  leaseDurationMs: number,
  now: Date = new Date()
): Promise<Job> {
  const [renewed] = await db
    .update(jobs)
    .set({
      leaseExpiresAt: new Date(now.getTime() + leaseDurationMs),
      updatedAt: now,
    })
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.status, "running"),
        eq(jobs.leaseOwner, workerId)
      )
    )
    .returning();

  if (!renewed) {
    throw new Error(`任务 ${jobId} 已失去租约，不能续租`);
  }

  return renewed;
}

/** lease-authoritative 进度写入：仅当前持约的 running 任务可刷新 progress。 */
export async function updateJobProgress(
  db: Db,
  jobId: number,
  workerId: string,
  progress: Record<string, unknown>,
  now: Date = new Date()
): Promise<boolean> {
  const updated = await db
    .update(jobs)
    .set({ progress, updatedAt: now })
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.status, "running"),
        eq(jobs.leaseOwner, workerId),
        gte(jobs.leaseExpiresAt, now)
      )
    )
    .returning({ id: jobs.id });
  return updated.length > 0;
}

/** 原子提交前的租约复核：lost lease 时拒绝提交。带行锁，可在事务首句调用。 */
export async function assertJobLease(
  db: Db,
  jobId: number,
  workerId: string,
  now: Date = new Date()
): Promise<void> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.status, "running"),
        eq(jobs.leaseOwner, workerId),
        gte(jobs.leaseExpiresAt, now)
      )
    )
    .limit(1)
    .for("update");
  if (rows.length === 0) {
    throw new GraphLeaseLostError(`job ${jobId} 不再由 ${workerId} 持有`);
  }
}

export interface JobProgressSinkOptions {
  /** 同一 stage 内的最小写入间隔；stage 切换总是立即写入 */
  minIntervalMs?: number;
  now?: () => Date;
}

/**
 * 节流的任务进度 sink：写入必须通过 lease-authoritative 条件 UPDATE，
 * 租约丢失时抛 GraphLeaseLostError 终止当前执行（不得继续刷新进度或提交）。
 */
export function createJobProgressSink(
  db: Db,
  jobId: number,
  workerId: string,
  options: JobProgressSinkOptions = {}
): (progress: Record<string, unknown>) => Promise<void> {
  const minIntervalMs = options.minIntervalMs ?? 2_000;
  let lastWriteAt = 0;
  let lastStage: string | undefined;
  return async (progress) => {
    const now = options.now ? options.now() : new Date();
    const stage = typeof progress.stage === "string" ? progress.stage : undefined;
    if (stage === lastStage && now.getTime() - lastWriteAt < minIntervalMs) return;
    const written = await updateJobProgress(db, jobId, workerId, progress, now);
    if (!written) {
      throw new GraphLeaseLostError(`job ${jobId} 已失去租约，不能写入进度`);
    }
    lastWriteAt = now.getTime();
    lastStage = stage;
  };
}

/**
 * 记录失败并根据 attempt 决定等待重试或进入 dead。
 */
export async function failJob(
  db: Db,
  jobId: number,
  workerId: string,
  error: unknown,
  options: FailJobOptions = {}
): Promise<Job> {
  const now = options.now ?? new Date();
  const retryDelayMs = options.retryDelayMs ?? 60_000;
  const message = error instanceof Error ? error.message : String(error);

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.status, "running"),
          eq(jobs.leaseOwner, workerId)
        )
      )
      .limit(1)
      .for("update");

    if (!current) {
      throw new Error(`任务 ${jobId} 已失去租约，不能记录失败`);
    }

    const isDead = current.attempt >= current.maxAttempts;
    const [failed] = await tx
      .update(jobs)
      .set({
        status: isDead ? "dead" : "retry_wait",
        availableAt: isDead
          ? current.availableAt
          : new Date(now.getTime() + retryDelayMs),
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: message,
        completedAt: isDead ? now : null,
        updatedAt: now,
      })
      .where(eq(jobs.id, current.id))
      .returning();

    if (!failed) {
      throw new Error(`任务 ${jobId} 失败状态未能保存`);
    }

    return failed;
  });
}

/**
 * 回收因 Worker 退出而过期的租约。
 */
export async function recoverExpiredJobs(
  db: Db,
  now: Date = new Date()
): Promise<number> {
  const retryable = await db
    .update(jobs)
    .set({
      status: "retry_wait",
      availableAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: "Worker 租约过期，任务已重新排队",
      updatedAt: now,
    })
    .where(
      and(
        eq(jobs.status, "running"),
        lte(jobs.leaseExpiresAt, now),
        lt(jobs.attempt, jobs.maxAttempts)
      )
    )
    .returning({ id: jobs.id });

  const exhausted = await db
    .update(jobs)
    .set({
      status: "dead",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: "Worker 租约过期且已达到最大尝试次数",
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(jobs.status, "running"),
        lte(jobs.leaseExpiresAt, now),
        gte(jobs.attempt, jobs.maxAttempts)
      )
    )
    .returning({ id: jobs.id });

  return retryable.length + exhausted.length;
}
