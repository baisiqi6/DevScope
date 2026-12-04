/**
 * @package @devscope/api/routes
 * @description 工作流状态查询路由
 *
 * 提供工作流执行状态的查询接口，用于前端恢复分析状态。
 *
 * @module workflow-status
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createDb, hasConflictingWorkflowJob, workflowExecutions } from "@devscope/db";
import { and, eq } from "drizzle-orm";
import { getOrCreateCurrentUserId } from "../current-user";
import { inviteBetaReadPreflight, readRequestPrincipal, touchRequestPrincipal, type InviteBetaConfig } from "../auth-routes";

export const safeExecutionId = /^[a-zA-Z0-9_-]{1,128}$/;

export async function registerWorkflowStatusRoute(
  fastify: FastifyInstance,
  { inviteBeta }: { inviteBeta?: InviteBetaConfig } = {},
): Promise<void> {
  const path = "/api/workflow/status/:executionId";
  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const { executionId } = req.params as { executionId: string };

    try {
      if (inviteBeta && !safeExecutionId.test(executionId)) {
        return reply.code(400).send({ error: "INVALID_REQUEST" });
      }
      const active = inviteBeta ? await readRequestPrincipal(req, inviteBeta) : null;
      if (inviteBeta && !active?.ok) {
        return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
      }
      const db = inviteBeta?.db ?? createDb();
      const userId = active?.ok ? active.principal.userId : await getOrCreateCurrentUserId(db);

      const rows = await db
        .select({
          executionId: workflowExecutions.executionId,
          status: workflowExecutions.status,
          workflowType: workflowExecutions.workflowType,
          error: workflowExecutions.error,
          startedAt: workflowExecutions.startedAt,
          completedAt: workflowExecutions.completedAt,
          result: workflowExecutions.result,
        })
        .from(workflowExecutions)
        .where(and(
          eq(workflowExecutions.executionId, executionId),
          eq(workflowExecutions.userId, userId),
        ))
        .limit(1);

      if (rows.length === 0 || await hasConflictingWorkflowJob(db, executionId, userId)) {
        return reply.status(404).send({
          error: "Execution not found",
          executionId,
        });
      }

      const row = rows[0];
      const status = {
        executionId: row.executionId,
        status: row.status,
        workflowType: row.workflowType,
        error: row.error,
        startedAt: row.startedAt.toISOString(),
        completedAt: row.completedAt?.toISOString() ?? null,
        hasReport: row.result !== null,
      };
      if (inviteBeta && active?.ok) await touchRequestPrincipal(inviteBeta, active);
      return reply.send(status);
    } catch (error) {
      if (inviteBeta) return reply.code(500).send({ error: "INTERNAL_SERVER_ERROR" });
      console.error("[WorkflowStatus] Failed to query status:", error);
      return reply.status(500).send({
        error: "Failed to query workflow status",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (inviteBeta) {
    fastify.all(path, { onRequest: inviteBetaReadPreflight }, handler);
    return;
  }
  fastify.get(path, handler);
  console.log("[WorkflowStatus] Route registered at GET /api/workflow/status/:executionId");
}
