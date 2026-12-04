/**
 * @package @devscope/api/routes/sse
 * @description Agent 工作流 SSE 端点
 *
 * 提供 Server-Sent Events 端点，用于实时推送 Agent 思考过程。
 *
 * @module agent-workflow
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createDb, GitHubCredentialDecryptError, resolveActiveGitHubCredential } from "@devscope/db";
import { TRPCError } from "@trpc/server";
import {
  agentWorkflowRequestSchema,
  type AgentWorkflowEvent,
} from "@devscope/shared";
import {
  hasClaimedRequestUserId,
  hasSupportedCredential,
  isAuthorizedWrite,
  readRequestPrincipal,
  recordPatScopeDenied,
  touchRequestPrincipal,
  type InviteBetaConfig,
} from "../../auth-routes";
import { requireWatchedRepositoryByFullName } from "../../context";
import { PrincipalRateLimiter } from "../../rate-limit";
import { getOrCreateCurrentUserId } from "../../current-user";
import { runAgentWorkflow } from "../../services/agent-workflow";

// ============================================================================
// SSE 辅助函数
// ============================================================================

/**
 * 发送 SSE 事件
 */
function sendEvent(reply: FastifyReply, event: AgentWorkflowEvent): void {
  if (!reply.raw.writableEnded && !reply.raw.destroyed) {
    reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}


// ============================================================================
// SSE 端点注册
// ============================================================================

/**
 * 注册 Agent 工作流 SSE 端点
 */
const streamPath = "/api/agent/workflow/stream";

export async function registerAgentWorkflowSSE(
  fastify: FastifyInstance,
  options?: { inviteBeta?: InviteBetaConfig; rateLimiter?: PrincipalRateLimiter },
): Promise<void> {
  if (options?.inviteBeta) {
    const config = options.inviteBeta;
    registerInviteBetaAgentWorkflow(
      fastify, config, options.rateLimiter ?? new PrincipalRateLimiter(config.rateLimits, config.now),
    );
    return;
  }

  fastify.post(streamPath, async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = agentWorkflowRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid workflow request",
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;

    // 设置 SSE 响应头
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.setHeader("X-Accel-Buffering", "no"); // 禁用 nginx 缓冲

    // CORS 头（允许前端直接访问）
    reply.raw.setHeader("Access-Control-Allow-Origin", "*");
    reply.raw.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    reply.raw.setHeader("Access-Control-Allow-Headers", "Content-Type");

    const db = createDb();
    let executionUserId: number;
    try {
      executionUserId = await getOrCreateCurrentUserId(db);
    } catch (e) {
      console.error("[SSE] Failed to resolve current user:", e);
      sendEvent(reply, {
        type: "complete",
        data: {
          executionId: "",
          status: "failed",
          error: "无法初始化工作流执行记录",
          timestamp: new Date().toISOString(),
        },
      });
      reply.raw.end();
      return;
    }

    const abortController = new AbortController();
    const abortWorkflow = () => abortController.abort();
    req.raw.once("aborted", abortWorkflow);
    reply.raw.once("close", () => {
      if (!reply.raw.writableEnded) {
        abortWorkflow();
      }
    });

    try {
      await runAgentWorkflow(db, executionUserId, input, {
        onEvent: (event) => sendEvent(reply, event),
      }, { signal: abortController.signal });
    } catch (error) {
      if (!abortController.signal.aborted) {
        console.error("[SSE] Agent workflow error:", error);
      }
    }

    if (!reply.raw.writableEnded && !reply.raw.destroyed) {
      reply.raw.end();
    }
  });

  console.log("[SSE] Agent workflow SSE endpoint registered at POST /api/agent/workflow/stream");
}


function registerInviteBetaAgentWorkflow(
  fastify: FastifyInstance,
  config: InviteBetaConfig,
  rateLimiter: PrincipalRateLimiter,
): void {
  fastify.all(streamPath, {
    onRequest: async (req, reply) => {
      if (req.method !== "POST") {
        await reply.header("Allow", "POST").code(405).send({ error: "METHOD_NOT_ALLOWED" });
      } else if (!hasSupportedCredential(req)) {
        await reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
      }
    },
  }, async (req, reply) => {
    const active = await readRequestPrincipal(req, config);
    if (!active.ok) return reply.code(active.status).send({ error: "AUTHENTICATION_REQUIRED" });

    const { principal } = active;
    const forbidden = () => reply.code(403).send({ error: "FORBIDDEN" });
    if (principal.authMethod === "pat" && principal.patScope !== "write") {
      await recordPatScopeDenied(config, principal, req, "write_scope_required");
      return forbidden();
    }
    if (principal.authMethod === "session" && !isAuthorizedWrite(req, config, principal)) return forbidden();
    if (hasClaimedRequestUserId(req) ||
        (typeof req.body === "object" && req.body !== null && Object.hasOwn(req.body, "userId"))) {
      return forbidden();
    }

    const input = agentWorkflowRequestSchema.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "INVALID_REQUEST" });
    try {
      for (const repo of new Set(input.data.repos)) {
        await requireWatchedRepositoryByFullName(config.db, principal.userId, repo);
      }
    } catch (error) {
      if (error instanceof TRPCError && error.code === "NOT_FOUND") {
        return reply.code(404).send({ error: "RESOURCE_NOT_FOUND" });
      }
      throw error;
    }

    const credential = config.credentialEncryptionKey === undefined ? null : await resolveActiveGitHubCredential(config.db, {
      userId: principal.userId, encryptionKey: config.credentialEncryptionKey, now: config.now(),
    }).catch((error: unknown) => {
      if (error instanceof GitHubCredentialDecryptError) return null;
      throw error;
    });
    if (!credential?.accessToken.trim()) {
      return reply.code(412).send({ error: "GITHUB_CREDENTIAL_REQUIRED" });
    }

    const slot = rateLimiter.acquireSseSlot(principal.userId);
    if (!slot.ok) {
      await rateLimiter.auditExceeded(config.db, principal, "sse_concurrency", streamPath);
      return reply.code(429).send({ error: "Rate limit exceeded" });
    }
    if (!rateLimiter.consume(principal.userId, "ai_io")) {
      slot.release();
      await rateLimiter.auditExceeded(config.db, principal, "ai_io", streamPath);
      return reply.code(429).send({ error: "Rate limit exceeded" });
    }

    const abortController = new AbortController();
    const abortWorkflow = () => abortController.abort();
    let hijacked = false;
    let terminalSent = false;
    req.raw.once("aborted", abortWorkflow);
    reply.raw.once("close", abortWorkflow);
    try {
      await touchRequestPrincipal(config, active);
      reply.hijack();
      hijacked = true;
      if (reply.raw.destroyed || req.raw.aborted) return;

      reply.raw.setHeader("Content-Type", "text/event-stream");
      reply.raw.setHeader("Cache-Control", "no-store");
      reply.raw.setHeader("Connection", "keep-alive");
      reply.raw.setHeader("X-Accel-Buffering", "no");
      reply.raw.setHeader("Vary", "Origin");
      if (req.headers.origin === config.origin) {
        reply.raw.setHeader("Access-Control-Allow-Origin", config.origin);
        reply.raw.setHeader("Access-Control-Allow-Credentials", "true");
      }
      reply.raw.flushHeaders();

      const runWorkflow = config.externalServices?.runAgentWorkflow ?? runAgentWorkflow;
      await runWorkflow(config.db, principal.userId, input.data, {
        onEvent: (event) => {
          if (event.type !== "complete") return sendEvent(reply, event);
          if (terminalSent) return;
          terminalSent = true;
          sendEvent(reply, event.data.status === "failed"
            ? { ...event, data: { ...event.data, error: "Workflow failed" } }
            : event);
        },
      }, {
        signal: abortController.signal,
        githubToken: credential.accessToken,
        allowEnvGitHubFallback: false,
        allowedRepos: input.data.repos,
        publicOnly: true,
      });
    } catch (error) {
      if (!hijacked) throw error;
      if (!terminalSent && !abortController.signal.aborted) {
        try {
          sendEvent(reply, {
            type: "complete",
            data: {
              executionId: "",
              status: "failed",
              error: "Workflow failed",
              timestamp: config.now().toISOString(),
            },
          });
        } catch {
          reply.raw.destroy();
        }
      }
    } finally {
      req.raw.removeListener("aborted", abortWorkflow);
      reply.raw.removeListener("close", abortWorkflow);
      slot.release();
      if (hijacked && !reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    }
  });
}
