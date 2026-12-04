import { z } from "zod";
import { router, authenticatedProcedure } from "../trpc";
import {
  enqueueRestartableJob,
  getJobByIdempotencyKey,
  getRepoGraphData,
  GRAPH_REBUILD_JOB,
  GRAPH_REBUILD_JOB_KEY,
  graphRebuildJobPayloadSchema,
} from "@devscope/db";
import {
  graphRebuildProgressSchema,
  rebuildGraphStatusSchema,
  rebuildRepoGraphResultSchema,
  repoGraphSchema,
} from "@devscope/shared";
import { enforceBetaQuota, resolveRequestUserId, resolveUserGitHubTokenForRequest } from "../context";

export const graphRouter = router({
  getRepoGraph: authenticatedProcedure
    .output(repoGraphSchema)
    .query(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      return getRepoGraphData(ctx.db, userId);
    }),

  startRebuildGraph: authenticatedProcedure
    .output(z.object({
      status: z.literal("running"),
      startedAt: z.string(),
      alreadyRunning: z.boolean(),
    }))
    .mutation(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      await resolveUserGitHubTokenForRequest(ctx, userId);
      await enforceBetaQuota(ctx, "job_enqueue", "graph.startRebuildGraph");
      const requestedAt = ctx.now?.() ?? new Date();
      const { job, enqueued } = await enqueueRestartableJob(ctx.db, {
        userId,
        type: GRAPH_REBUILD_JOB,
        idempotencyKey: GRAPH_REBUILD_JOB_KEY,
        payload: { requestedAt: requestedAt.toISOString() },
        priority: 10,
        maxAttempts: 3,
      });
      const payload = graphRebuildJobPayloadSchema.parse(job.payload);

      return {
        status: "running" as const,
        startedAt: (job.startedAt ?? new Date(payload.requestedAt)).toISOString(),
        alreadyRunning: !enqueued,
      };
    }),

  getRebuildGraphStatus: authenticatedProcedure
    .output(rebuildGraphStatusSchema)
    .query(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      const job = await getJobByIdempotencyKey(ctx.db, userId, GRAPH_REBUILD_JOB_KEY, GRAPH_REBUILD_JOB);

      if (!job) {
        return {
          status: "idle" as const,
          startedAt: null,
          finishedAt: null,
          result: null,
          error: null,
          progress: null,
        };
      }

      const payload = graphRebuildJobPayloadSchema.parse(job.payload);
      const startedAt = (job.startedAt ?? new Date(payload.requestedAt)).toISOString();
      // progress 由 lease owner 写入；读取时再次校验，损坏行降级为 null
      const parsedProgress = job.progress
        ? graphRebuildProgressSchema.safeParse(job.progress)
        : null;
      const progress = parsedProgress?.success ? parsedProgress.data : null;
      if (job.status === "succeeded") {
        const result = rebuildRepoGraphResultSchema.parse(job.result);
        return {
          status: "completed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result,
          error: null,
          progress,
        };
      }

      if (job.status === "dead" || job.status === "cancelled" || job.status === "blocked_auth") {
        return {
          status: "failed" as const,
          startedAt,
          finishedAt: job.completedAt?.toISOString() ?? job.updatedAt.toISOString(),
          result: null,
          error: job.status === "blocked_auth"
            ? "GitHub credential required"
            : job.lastError ?? (job.status === "cancelled" ? "图谱重建已取消" : "图谱重建失败"),
          progress,
        };
      }

      return {
        status: "running" as const,
        startedAt,
        finishedAt: null,
        result: null,
        error: null,
        progress,
      };
    }),
});

