/**
 * @package @devscope/api/routes
 * @description 报告 API 路由
 *
 * 提供报告的查询、加载等功能。
 *
 * @module reports
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  createDb,
  getWorkflowReportByExecutionId,
  hasAnyWorkflowReportForExecution,
  hasConflictingWorkflowJob,
  loadReport,
  ownsWorkflowExecution,
} from "@devscope/db";
import { competitiveAnalysisReportSchema } from "@devscope/shared";
import { findCurrentUserId } from "../current-user";
import { inviteBetaReadPreflight, readRequestPrincipal, touchRequestPrincipal, type InviteBetaConfig } from "../auth-routes";
import { safeExecutionId } from "./workflow-status";

export async function registerReportsRoutes(
  fastify: FastifyInstance,
  { inviteBeta }: { inviteBeta?: InviteBetaConfig } = {},
): Promise<void> {
  const path = "/api/reports/:executionId";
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
      const userId = active?.ok ? active.principal.userId : await findCurrentUserId(db);

      if (userId === null) {
        return reply.status(404).send({
          error: "Report not found",
          executionId,
        });
      }

      // 仅在报告尚未入库、执行属于当前用户且无异主任务时读取旧文件。
      let report = await getWorkflowReportByExecutionId(db, executionId, userId);
      if (
        !report &&
        !(await hasAnyWorkflowReportForExecution(db, executionId)) &&
        await ownsWorkflowExecution(db, executionId, userId) &&
        !(await hasConflictingWorkflowJob(db, executionId, userId))
      ) {
        const cachedReport = await loadReport(executionId);
        report = cachedReport
          ? competitiveAnalysisReportSchema.parse(cachedReport)
          : null;
      }

      if (!report) {
        return reply.status(404).send({
          error: "Report not found",
          executionId,
        });
      }

      if (inviteBeta && active?.ok) await touchRequestPrincipal(inviteBeta, active);
      return reply.send(report);
    } catch (error) {
      if (inviteBeta) return reply.code(500).send({ error: "INTERNAL_SERVER_ERROR" });
      console.error("[Reports] Failed to load report:", error);
      return reply.status(500).send({
        error: "Failed to load report",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (inviteBeta) {
    fastify.all(path, { onRequest: inviteBetaReadPreflight }, handler);
  } else {
    fastify.get(path, handler);
  }
}
