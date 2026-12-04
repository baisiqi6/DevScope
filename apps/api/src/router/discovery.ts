import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createGithubDiscoveryJobPayload,
  enqueueRestartableJob,
  enqueueRepositoryIdentityBackfillJob,
  getJobByIdempotencyKey,
  getLatestRepositoryIdentityBackfillJob,
  getLatestGitHubTrendingSnapshot,
  getLatestSharedGitHubDiscoverySnapshot,
  recordAuditEvent,
  GITHUB_DISCOVERY_JOB,
  GITHUB_DISCOVERY_JOB_KEY,
  GITHUB_TRENDING_SYNC_JOB,
  GITHUB_TRENDING_SYNC_JOB_KEY,
  githubDiscoveryJobPayloadSchema,
  githubDiscoveryJobResultSchema,
  githubTrendingSyncJobPayloadSchema,
  githubTrendingSyncJobResultSchema,
  listRadarCandidates,
  repositoryIdentityBackfillJobPayloadSchema,
  repositoryIdentityBackfillJobResultSchema,
  RepositoryIdentityBackfillVersionUsedError,
} from "@devscope/db";
import { router, authenticatedProcedure, maintenanceAdminProcedure } from "../trpc";
import { enforceBetaQuota, resolveRequestUserId, resolveUserGitHubTokenForRequest } from "../context";

const periodSchema = z.enum(["daily", "weekly", "monthly"]);

const trendingSyncStatusSchema = z.object({
  status: z.enum(["idle", "running", "completed", "failed"]),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  result: githubTrendingSyncJobResultSchema.nullable(),
  error: z.string().nullable(),
});

const radarSyncStatusSchema = z.object({
  status: z.enum(["idle", "running", "completed", "failed"]),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  result: githubDiscoveryJobResultSchema.nullable(),
  error: z.string().nullable(),
});

const repositoryIdentityBackfillStatusSchema = z.object({
  status: z.enum(["idle", "running", "applied", "blocked", "failed"]),
  version: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  result: repositoryIdentityBackfillJobResultSchema.nullable(),
  error: z.string().nullable(),
});

export const discoveryRouter = router({
  startRepositoryIdentityBackfill: maintenanceAdminProcedure
    .input(z.object({
      version: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9._-]+$/).optional(),
    }).default({}))
    .output(z.object({
      jobId: z.number().int().positive(),
      version: z.string(),
      status: z.literal("running"),
      alreadyRunning: z.boolean(),
    }))
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const requestedAt = ctx.now?.() ?? new Date();
      const version = input.version
        ?? requestedAt.toISOString().replace(/[-:.]/g, "");
      const options = { userId, version, requestedAt };
      const { job, enqueued } = await (ctx.authMode === "invite-beta"
        ? ctx.db.transaction(async (tx) => {
            const result = await enqueueRepositoryIdentityBackfillJob(tx, options);
            await recordAuditEvent(tx, {
              actorUserId: userId, actorKind: "admin", action: "admin.backfill.start", outcome: "success",
              targetType: "job", targetId: String(result.job.id),
              metadata: { version, enqueued: result.enqueued }, now: requestedAt,
            });
            return result;
          })
        : enqueueRepositoryIdentityBackfillJob(ctx.db, options)
      ).catch((error: unknown) => {
        if (error instanceof RepositoryIdentityBackfillVersionUsedError) {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        throw error;
      });
      const payload = repositoryIdentityBackfillJobPayloadSchema.parse(job.payload);
      return {
        jobId: job.id,
        version: payload.version,
        status: "running" as const,
        alreadyRunning: !enqueued,
      };
    }),

  getRepositoryIdentityBackfillStatus: maintenanceAdminProcedure
    .output(repositoryIdentityBackfillStatusSchema)
    .query(async ({ ctx }) => {
      const job = await getLatestRepositoryIdentityBackfillJob(ctx.db);
      if (!job) {
        return {
          status: "idle" as const,
          version: null,
          startedAt: null,
          finishedAt: null,
          result: null,
          error: null,
        };
      }
      const payload = repositoryIdentityBackfillJobPayloadSchema.parse(job.payload);
      const startedAt = (job.startedAt ?? new Date(payload.requestedAt)).toISOString();
      if (job.status === "succeeded") {
        const result = repositoryIdentityBackfillJobResultSchema.parse(job.result);
        return {
          status: result.outcome,
          version: payload.version,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result,
          error: null,
        };
      }
      if (job.status === "dead" || job.status === "cancelled") {
        return {
          status: "failed" as const,
          version: payload.version,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: null,
          error: job.lastError ?? "Repository identity backfill failed",
        };
      }
      return {
        status: "running" as const,
        version: payload.version,
        startedAt,
        finishedAt: null,
        result: null,
        error: null,
      };
    }),

  getTrending: authenticatedProcedure
    .input(z.object({
      period: periodSchema.default("daily"),
      language: z.string().regex(/^(all|[a-z0-9+.#-]+)$/).default("all"),
    }).default({}))
    .query(async ({ ctx, input }) => {
      const result = await getLatestGitHubTrendingSnapshot(
        ctx.db,
        input.period,
        input.language,
      );
      if (!result) return null;

      return {
        period: result.snapshot.period,
        language: result.snapshot.language,
        snapshotDate: result.snapshot.snapshotDate,
        sourceUrl: result.snapshot.sourceUrl,
        fetchedAt: result.snapshot.fetchedAt.toISOString(),
        entries: result.entries.map((entry) => ({
          rank: entry.rank,
          fullName: entry.fullName,
          url: entry.url,
          description: entry.description,
          language: entry.language,
          stars: entry.stars,
          forks: entry.forks,
          starsInPeriod: entry.starsInPeriod,
        })),
      };
    }),

  getRadar: authenticatedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).default(50) }).default({}))
    .query(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const candidates = await listRadarCandidates(ctx.db, userId, input.limit);
      return candidates.map((candidate) => ({
        id: candidate.id,
        fullName: candidate.fullName,
        url: candidate.url,
        description: candidate.description,
        language: candidate.language,
        stars: candidate.stars,
        forks: candidate.forks,
        status: candidate.status,
        source: candidate.source,
        score: candidate.deterministicScore,
        scoreBreakdown: candidate.scoreBreakdown,
        evidence: candidate.evidence,
        firstSeenAt: candidate.firstSeenAt.toISOString(),
        lastSeenAt: candidate.lastSeenAt.toISOString(),
      }));
    }),

  getSharedDiscovery: authenticatedProcedure
    .output(z.object({
      snapshot: z.object({
        id: z.number().int(),
        source: z.string(),
        snapshotDate: z.string(),
        query: z.string(),
        queryFingerprint: z.string(),
        fetchedAt: z.string(),
        entryCount: z.number().int(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
      entries: z.array(z.object({
        id: z.number().int(),
        snapshotId: z.number().int(),
        rank: z.number().int(),
        githubRepoId: z.string().nullable(),
        fullName: z.string(),
        name: z.string(),
        owner: z.string(),
        url: z.string(),
        description: z.string().nullable(),
        language: z.string().nullable(),
        stars: z.number().int(),
        forks: z.number().int(),
        openIssues: z.number().int(),
        topics: z.array(z.string()),
        evidence: z.record(z.unknown()),
        createdAt: z.string(),
      })),
    }).nullable())
    .query(async ({ ctx }) => {
      const result = await getLatestSharedGitHubDiscoverySnapshot(ctx.db);
      if (!result) return null;

      const { snapshot, entries } = result;
      return {
        snapshot: {
          ...snapshot,
          fetchedAt: snapshot.fetchedAt.toISOString(),
          createdAt: snapshot.createdAt.toISOString(),
          updatedAt: snapshot.updatedAt.toISOString(),
        },
        entries: entries.map((entry) => ({ ...entry, createdAt: entry.createdAt.toISOString() })),
      };
    }),

  startRadarSync: authenticatedProcedure
    .output(z.object({
      status: z.literal("running"),
      startedAt: z.string(),
      alreadyRunning: z.boolean(),
    }))
    .mutation(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      await resolveUserGitHubTokenForRequest(ctx, userId);
      await enforceBetaQuota(ctx, "job_enqueue", "discovery.startRadarSync");
      const payload = createGithubDiscoveryJobPayload(ctx.now?.() ?? new Date());
      const { job, enqueued } = await enqueueRestartableJob(ctx.db, {
        userId,
        type: GITHUB_DISCOVERY_JOB,
        idempotencyKey: GITHUB_DISCOVERY_JOB_KEY,
        payload,
        maxAttempts: 3,
      });
      const storedPayload = githubDiscoveryJobPayloadSchema.parse(job.payload);
      const requestedAt = storedPayload.requestedAt
        ? new Date(storedPayload.requestedAt)
        : job.updatedAt;

      return {
        status: "running" as const,
        startedAt: (job.startedAt ?? requestedAt).toISOString(),
        alreadyRunning: !enqueued,
      };
    }),

  getRadarSyncStatus: authenticatedProcedure
    .output(radarSyncStatusSchema)
    .query(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      const job = await getJobByIdempotencyKey(
        ctx.db,
        userId,
        GITHUB_DISCOVERY_JOB_KEY,
        GITHUB_DISCOVERY_JOB,
      );
      if (!job) {
        return {
          status: "idle" as const,
          startedAt: null,
          finishedAt: null,
          result: null,
          error: null,
        };
      }

      const payload = githubDiscoveryJobPayloadSchema.parse(job.payload);
      const requestedAt = payload.requestedAt ? new Date(payload.requestedAt) : job.updatedAt;
      const startedAt = (job.startedAt ?? requestedAt).toISOString();
      if (job.status === "succeeded") {
        return {
          status: "completed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: githubDiscoveryJobResultSchema.parse(job.result),
          error: null,
        };
      }
      if (job.status === "dead" || job.status === "cancelled" || job.status === "blocked_auth") {
        return {
          status: "failed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: null,
          error: job.status === "blocked_auth" ? "GitHub credential required" : job.lastError ?? "DevScope 发现榜同步失败",
        };
      }

      return {
        status: "running" as const,
        startedAt,
        finishedAt: null,
        result: null,
        error: null,
      };
    }),

  startTrendingSync: authenticatedProcedure
    .output(z.object({
      status: z.literal("running"),
      startedAt: z.string(),
      alreadyRunning: z.boolean(),
    }))
    .mutation(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      await enforceBetaQuota(ctx, "job_enqueue", "discovery.startTrendingSync");
      const requestedAt = ctx.now?.() ?? new Date();
      const { job, enqueued } = await enqueueRestartableJob(ctx.db, {
        userId,
        type: GITHUB_TRENDING_SYNC_JOB,
        idempotencyKey: GITHUB_TRENDING_SYNC_JOB_KEY,
        payload: {
          requestedAt: requestedAt.toISOString(),
          snapshotDate: requestedAt.toISOString().slice(0, 10),
          language: "all",
          periods: ["daily", "weekly", "monthly"],
        },
        maxAttempts: 3,
      });
      const payload = githubTrendingSyncJobPayloadSchema.parse(job.payload);

      return {
        status: "running" as const,
        startedAt: (job.startedAt ?? new Date(payload.requestedAt)).toISOString(),
        alreadyRunning: !enqueued,
      };
    }),

  getTrendingSyncStatus: authenticatedProcedure
    .output(trendingSyncStatusSchema)
    .query(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      const job = await getJobByIdempotencyKey(
        ctx.db,
        userId,
        GITHUB_TRENDING_SYNC_JOB_KEY,
        GITHUB_TRENDING_SYNC_JOB,
      );
      if (!job) {
        return {
          status: "idle" as const,
          startedAt: null,
          finishedAt: null,
          result: null,
          error: null,
        };
      }

      const payload = githubTrendingSyncJobPayloadSchema.parse(job.payload);
      const startedAt = (job.startedAt ?? new Date(payload.requestedAt)).toISOString();
      if (job.status === "succeeded") {
        return {
          status: "completed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: githubTrendingSyncJobResultSchema.parse(job.result),
          error: null,
        };
      }
      if (job.status === "dead" || job.status === "cancelled") {
        return {
          status: "failed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: null,
          error: job.lastError ?? "GitHub Trending 同步失败",
        };
      }

      return {
        status: "running" as const,
        startedAt,
        finishedAt: null,
        result: null,
        error: null,
      };
    }),
});
