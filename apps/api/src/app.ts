import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { parseCredentialEncryptionKey, type Db } from "@devscope/db";
import { TRPCError, getTRPCErrorFromUnknown } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { TRPC_ERROR_CODES_BY_KEY } from "@trpc/server/rpc";
import {
  hasClaimedRequestUserId,
  hasSupportedCredential,
  isAuthorizedWrite,
  readBearerPatToken,
  readRequestPrincipal,
  recordPatScopeDenied,
  registerAuthRoutes,
  setSessionCookies,
  touchRequestPrincipal,
  type InviteBetaConfig,
  type InviteBetaOptions,
} from "./auth-routes";
import type { Context, RotatedSession } from "./context";
import { appRouter } from "./router";
import { registerDocsRoute } from "./docs";
import { registerRemoteMcpRoute } from "./routes/mcp";
import { registerAgentWorkflowSSE } from "./routes/sse/agent-workflow";
import { registerReportsRoutes } from "./routes/reports";
import { registerWorkflowStatusRoute } from "./routes/workflow-status";
import { parseTRPCQueryInput, unwrapTRPCInput } from "./trpc-input";
import { fastifyOptions } from "./server-options";
import { PrincipalRateLimiter } from "./rate-limit";

type ApiAppOptions = { mode: "single-user"; db: Db } | ({ mode: "invite-beta" } & InviteBetaOptions);

function createSingleUserTRPCHandler(db: Db) {
  return async (req: any, reply: any) => {
    const path = (req.params as { path: string }).path;

    try {
      const context: Context = { db, req, res: reply.raw };
      const caller = appRouter.createCaller(context);

      // 解析输入 - 支持批量请求格式
      let input: any = undefined;

      if (req.method === "GET") {
        // GET 请求：从查询参数获取
        const query = req.query as Record<string, string>;
        if (query.input) {
          input = parseTRPCQueryInput(query.input);
        }
      } else {
        // POST 请求：支持批量请求格式
        const body = await req.body;
        const requestBody = body as any;

        input = unwrapTRPCInput(requestBody);
      }

      // 调用路由（支持批量请求）
      let result: any;

      // 检测批量请求格式: "getRepository,getReleases"
      if (path.includes(',')) {
        console.log("[tRPC] ✅ Detected batch request, path:", path);
        const paths = path.split(',');
        const batchInputs = Array.isArray(input) ? input : [input];

        // 处理批量请求
        const batchResults = await Promise.allSettled(
          paths.map((p, i) => (caller as any)[p](batchInputs[i]))
        );

        // 格式化批量响应
        result = batchResults.map((settled, index) => {
          if (settled.status === 'fulfilled') {
            return { result: { data: settled.value } };
          } else {
            console.error(`[tRPC] Batch item ${index} failed:`, settled.reason);
            return {
              error: {
                message: settled.reason?.message || 'Batch item failed',
                code: -32603,
                data: paths[index],
              }
            };
          }
        });
      } else {
        // 单个请求
        result = await (caller as any)[path](input);
      }

      // 返回结果（支持批量请求响应格式）
      reply.send(path.includes(',')
        ? result  // 批量请求：直接返回数组
        : {       // 单个请求：包装在 result.data 中
            result: {
              data: result,
            },
          }
      );
    } catch (error: any) {
      console.error("[tRPC] Error caught in createTRPCHandle:");
      console.error("[tRPC] Error type:", typeof error);
      console.error("[tRPC] Error name:", error?.name);
      console.error("[tRPC] Error message:", error?.message);
      console.error("[tRPC] Error stack:", error?.stack);

      // Zod 验证错误
      if (error.code === "invalid_type" || error.code === "ZodError") {
        console.error("[tRPC] Zod validation error");
        reply.code(400).send({
          error: {
            message: error.message || "Validation failed",
            code: "BAD_REQUEST",
            issues: error.issues || [error],
          },
        });
        return;
      }

      // 其他错误 - 返回详细的错误信息
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorDetails = {
        message: errorMessage,
        code: -32603,
        name: error?.name,
        ...(process.env.NODE_ENV === "development" && { stack: error?.stack }),
      };

      console.error("[tRPC] Sending error response:", errorDetails);
      reply.code(500).send({
        error: errorDetails,
      });
    }
  };
}

const anonymousQuery = { status: "admitted", kind: "query", auth: "anonymous" } as const;
const authenticatedQuery = { status: "admitted", kind: "query", auth: "authenticated" } as const;
const authenticatedMutation = { status: "admitted", kind: "mutation", auth: "authenticated" } as const;
const sessionOnlyQuery = { ...authenticatedQuery, sessionOnly: true } as const;
const sessionOnlyMutation = { ...authenticatedMutation, sessionOnly: true } as const;
const adminQuery = { ...sessionOnlyQuery, auth: "admin" } as const;
const adminMutation = { ...sessionOnlyMutation, auth: "admin" } as const;
const disabled = { status: "disabled", reason: "disabled" } as const;

export const inviteBetaRouteRegistry = {
  health: anonymousQuery,

  getRepositories: authenticatedQuery,
  getRepositoryCount: authenticatedQuery,
  getRepository: authenticatedQuery,
  getReleases: authenticatedQuery,
  getRepositoryDeleteImpact: authenticatedQuery,
  getRepositoryHealthReports: authenticatedQuery,
  getAnalysisStatus: authenticatedQuery,
  getHealthReport: authenticatedQuery,
  getEmbeddingStatus: authenticatedQuery,

  updateRepoNote: authenticatedMutation,
  updateRepoPriority: authenticatedMutation,
  archiveRepository: authenticatedMutation,
  unarchiveRepository: authenticatedMutation,
  deleteRepository: authenticatedMutation,
  syncEmbeddingStatus: authenticatedMutation,

  "groups.getAll": authenticatedQuery,
  "groups.getTree": authenticatedQuery,
  "groups.getAggregateWithMembers": authenticatedQuery,
  "groups.getActivityDigest": authenticatedQuery,
  "groups.getWithMembers": authenticatedQuery,

  "groups.create": authenticatedMutation,
  "groups.move": authenticatedMutation,
  "groups.update": authenticatedMutation,
  "groups.delete": authenticatedMutation,
  "groups.reorder": authenticatedMutation,
  "groups.reorderSiblings": authenticatedMutation,

  "groupMembers.add": authenticatedMutation,
  "groupMembers.remove": authenticatedMutation,
  "groupMembers.move": authenticatedMutation,
  "groupMembers.reorder": authenticatedMutation,
  "groupMembers.batchAdd": authenticatedMutation,

  "groupsQuery.getRepoGroups": authenticatedQuery,
  "groupsQuery.getUngroupedRepos": authenticatedQuery,
  "groupsQuery.searchGroups": authenticatedQuery,

  "externalResources.list": authenticatedQuery,
  "externalResources.get": authenticatedQuery,
  "externalResources.getContentStatus": authenticatedQuery,
  "externalResources.readContent": authenticatedQuery,

  "externalResources.save": authenticatedMutation,
  "externalResources.update": authenticatedMutation,
  "externalResources.remove": authenticatedMutation,
  "externalResources.enableContent": authenticatedMutation,

  "externalResourceGroups.list": authenticatedQuery,
  "externalResourceGroups.members": authenticatedQuery,

  "externalResourceGroups.create": authenticatedMutation,
  "externalResourceGroups.add": authenticatedMutation,
  "externalResourceGroups.remove": authenticatedMutation,

  "graph.getRepoGraph": authenticatedQuery,
  "discovery.getTrending": authenticatedQuery,
  "discovery.getRadar": authenticatedQuery,
  "discovery.getSharedDiscovery": authenticatedQuery,

  "invite.create": adminMutation,
  "invite.list": adminQuery,
  "invite.revoke": adminMutation,
  "admin.users.list": adminQuery,
  "admin.users.disable": adminMutation,

  "personalAccessToken.create": sessionOnlyMutation,
  "personalAccessToken.list": sessionOnlyQuery,
  "personalAccessToken.revoke": sessionOnlyMutation,
  "personalAccessToken.rotate": sessionOnlyMutation,

  greet: disabled,

  getFollowing: authenticatedQuery,
  syncFollowing: authenticatedMutation,
  getRepositoryStats: authenticatedQuery,
  collectRepository: authenticatedMutation,
  analyzeRepository: authenticatedMutation,
  semanticSearch: authenticatedMutation,

  startHealthAnalysis: authenticatedMutation,
  "externalResources.requestContent": authenticatedMutation,
  "graph.startRebuildGraph": authenticatedMutation,
  "graph.getRebuildGraphStatus": authenticatedQuery,
  "discovery.startRadarSync": authenticatedMutation,
  "discovery.getRadarSyncStatus": authenticatedQuery,
  "discovery.startTrendingSync": authenticatedMutation,
  "discovery.getTrendingSyncStatus": authenticatedQuery,

  "discovery.startRepositoryIdentityBackfill": adminMutation,
  "discovery.getRepositoryIdentityBackfillStatus": adminQuery,
} as const;

type RouteRegistry = typeof inviteBetaRouteRegistry;
type AdmittedBetaProcedure = {
  [Path in keyof RouteRegistry]: RouteRegistry[Path]["status"] extends "admitted" ? Path : never;
}[keyof RouteRegistry];

const betaProcedurePath = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/;

function isAdmittedBetaProcedure(path: string): path is AdmittedBetaProcedure {
  return Object.hasOwn(inviteBetaRouteRegistry, path) &&
    inviteBetaRouteRegistry[path as keyof RouteRegistry].status === "admitted";
}

function resolveCallerProcedure(caller: ReturnType<typeof appRouter.createCaller>, path: AdmittedBetaProcedure) {
  // tRPC's caller is a proxy. Check own properties on the router record before indexing it.
  let record: unknown = appRouter._def.record;
  let procedure: unknown = caller;
  for (const segment of path.split(".")) {
    if (typeof record !== "object" || record === null || !Object.hasOwn(record, segment)) {
      throw new TRPCError({ code: "FORBIDDEN" });
    }
    record = (record as Record<string, unknown>)[segment];
    procedure = (procedure as Record<string, unknown>)[segment];
  }
  return procedure as (input: unknown) => Promise<unknown>;
}

function hasClaimedUserId(input: unknown): boolean {
  return typeof input === "object" && input !== null && Object.hasOwn(input, "userId");
}

function readSliceInputs(req: FastifyRequest, rawInput: unknown, count: number, batch: boolean): unknown[] {
  const input: unknown = req.method === "GET" && rawInput !== undefined
    ? JSON.parse(typeof rawInput === "string" ? rawInput : "")
    : req.body;
  if (batch && Array.isArray(input)) {
    // Array items can carry a single-input wrapper, never a second set of batch indices.
    if (input.some((item: unknown) => typeof item === "object" && item !== null &&
      Object.keys(item).some((key) => /^\d+$/.test(key) && key !== "0"))) {
      throw new TRPCError({ code: "BAD_REQUEST" });
    }
    return input.map((item) => unwrapTRPCInput(item));
  }

  if (typeof input === "object" && input !== null && Object.keys(input).some((key) => /^\d+$/.test(key))) {
    const indexed = input as Record<string, unknown>;
    // Only read indices that correspond to admitted procedures.
    return Array.from({ length: count }, (_, index) => unwrapTRPCInput({ 0: indexed[index] }));
  }
  return [unwrapTRPCInput(input)];
}

function sliceError(error: unknown) {
  const trpcError = getTRPCErrorFromUnknown(error);
  const { code } = trpcError;
  const httpStatus = getHTTPStatusCodeFromError(trpcError);
  const messages: Partial<Record<typeof code, string>> = {
    BAD_REQUEST: "Invalid request",
    UNAUTHORIZED: "Authentication required",
    FORBIDDEN: "Forbidden",
    NOT_FOUND: "Resource not found",
    CONFLICT: "Conflict",
    TOO_MANY_REQUESTS: "Rate limit exceeded",
    PRECONDITION_FAILED: "GitHub credential required",
    SERVICE_UNAVAILABLE: "Service unavailable",
    METHOD_NOT_SUPPORTED: "Method not allowed",
  };
  return {
    error: {
      message: code === "FORBIDDEN" && trpcError.message === "Only public repositories are supported"
        ? trpcError.message
        : messages[code] ?? "Request failed",
      code: TRPC_ERROR_CODES_BY_KEY[code],
      data: { code, httpStatus },
    },
  };
}

function registerInviteBetaTRPC(app: FastifyInstance, config: InviteBetaConfig, rateLimiter: PrincipalRateLimiter) {
  const admitted = new WeakMap<FastifyRequest, {
    paths: AdmittedBetaProcedure[];
    kind: "query" | "mutation";
    needsPrincipal: boolean;
  }>();

  for (const prefix of ["/trpc", "/api/trpc"]) {
    app.all(prefix + "/:path?", {
      onRequest: async (req, reply) => {
        const { path } = req.params as { path?: string };
        const paths = (path ?? "").split(",");
        if (paths.some((name) => !betaProcedurePath.test(name))) {
          await reply.code(400).send(sliceError(new TRPCError({ code: "BAD_REQUEST" })));
          return;
        }
        if (!paths.every(isAdmittedBetaProcedure)) {
          await reply.code(403).send(sliceError(new TRPCError({ code: "FORBIDDEN" })));
          return;
        }
        const kind = req.method === "GET" ? "query" : req.method === "POST" ? "mutation" : null;
        if (!kind || paths.some((name) => inviteBetaRouteRegistry[name].kind !== kind)) {
          await reply.code(405).send(sliceError(new TRPCError({ code: "METHOD_NOT_SUPPORTED" })));
          return;
        }

        const needsPrincipal = paths.some((name) => inviteBetaRouteRegistry[name].auth !== "anonymous");
        if (needsPrincipal && !hasSupportedCredential(req)) {
          await reply.code(401).send(sliceError(new TRPCError({ code: "UNAUTHORIZED" })));
          return;
        }
        if ((kind === "mutation" && readBearerPatToken(req) === undefined && req.headers.origin !== config.origin) ||
            hasClaimedRequestUserId(req)) {
          await reply.code(403).send(sliceError(new TRPCError({ code: "FORBIDDEN" })));
          return;
        }
        admitted.set(req, { paths, kind, needsPrincipal });
      },
    }, async (req, reply) => {
      const preflight = admitted.get(req);
      if (!preflight) return reply.code(403).send(sliceError(new TRPCError({ code: "FORBIDDEN" })));
      const { paths, kind, needsPrincipal } = preflight;
      const active = needsPrincipal ? await readRequestPrincipal(req, config) : null;
      if (active && !active.ok) {
        return reply.code(active.status).send(sliceError(new TRPCError({ code: "UNAUTHORIZED" })));
      }
      const entries = paths.map((path) => inviteBetaRouteRegistry[path]);
      const principal = active?.principal;
      const forbidden = () => reply.code(403).send(sliceError(new TRPCError({ code: "FORBIDDEN" })));
      if (principal?.authMethod === "pat" && entries.some((entry) => "sessionOnly" in entry && entry.sessionOnly)) {
        await recordPatScopeDenied(config, principal, req, "session_required");
        return forbidden();
      }
      if (entries.some((entry) => entry.auth === "admin") && principal?.role !== "admin") return forbidden();
      if (kind === "mutation") {
        if (!principal) return forbidden();
        if (principal.authMethod === "pat" && principal.patScope !== "write") {
          await recordPatScopeDenied(config, principal, req, "write_scope_required");
          return forbidden();
        }
        if (principal.authMethod === "session" && !isAuthorizedWrite(req, config, principal)) return forbidden();
      }
      const query = req.query as Record<string, unknown>;
      const batch = paths.length > 1 || query.batch === "1";
      let inputs: unknown[];
      try {
        inputs = readSliceInputs(req, query.input, paths.length, batch);
      } catch {
        return reply.code(400).send(sliceError(new TRPCError({ code: "BAD_REQUEST" })));
      }
      if (hasClaimedUserId(req.body) || inputs.some(hasClaimedUserId)) {
        return forbidden();
      }
      let rotatedSession: RotatedSession | undefined;
      const context: Context = {
        db: config.db,
        req,
        res: reply,
        authMode: "invite-beta",
        principal: principal ?? null,
        sessionPepper: config.sessionPepper,
        now: config.now,
        credentialEncryptionKey: config.credentialEncryptionKey,
        externalServices: config.externalServices,
        rateLimiter,
        ...(active && "sessionToken" in active ? { sessionToken: active.sessionToken } : {}),
        onSessionRotated(rotated) {
          context.sessionToken = rotated.sessionToken;
          rotatedSession = rotated;
        },
      };
      const caller = appRouter.createCaller(context);
      const results = [];
      let usedPrincipal = false;
      for (const [index, path] of paths.entries()) {
        try {
          // Each procedure validates the transported input against its own schema.
          const procedure = resolveCallerProcedure(caller, path);
          const data = await procedure(inputs[index]);
          results.push({ result: { data } });
          usedPrincipal ||= inviteBetaRouteRegistry[path].auth !== "anonymous";
        } catch (error) {
          const formatted = sliceError(error);
          if (!batch) return reply.code(formatted.error.data.httpStatus).send(formatted);
          results.push(formatted);
        }
      }
      if (rotatedSession) {
        setSessionCookies(reply, config, rotatedSession);
      } else if (active && usedPrincipal) {
        // Update usage after successful dispatch without hiding a committed mutation on touch failure.
        await touchRequestPrincipal(config, active);
      }
      return reply.send(batch ? results : results[0]);
    });
  }
}

export function buildApiApp(options: ApiAppOptions): FastifyInstance {
  if (options.mode === "single-user") {
    const app = Fastify(fastifyOptions);
    const handler = createSingleUserTRPCHandler(options.db);
    app.all("/trpc/:path", handler);
    app.all("/api/trpc/:path", handler);
    registerRemoteMcpRoute(app);

    void app.register(cors, {
      origin: "*",
      credentials: true,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    });
    void app.register(async (server) => {
      await registerDocsRoute(server);
      await registerAgentWorkflowSSE(server);
      await registerReportsRoutes(server);
      await registerWorkflowStatusRoute(server);
    });
    return app;
  }

  if (!options.sessionPepper.trim()) throw new Error("Session pepper is required");
  const origin = new URL(options.origin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== options.origin) {
    throw new Error("Expected a single HTTP origin");
  }
  const callback = new URL(options.oauthCallbackUrl);
  if (!["http:", "https:"].includes(callback.protocol) || callback.username || callback.password || callback.hash) {
    throw new Error("Expected a fixed HTTP OAuth callback URL");
  }
  const config: InviteBetaConfig = {
    ...options,
    credentialEncryptionKey: options.credentialEncryptionKey === undefined
      ? undefined
      : parseCredentialEncryptionKey(options.credentialEncryptionKey),
    allowedScopes: [...(options.allowedScopes ?? [])],
    cookieSecure: options.cookieSecure ?? true,
    now: options.now ?? (() => new Date()),
  };

  const rateLimiter = new PrincipalRateLimiter(config.rateLimits, config.now);

  // OAuth callbacks carry one-time credentials in the URL.
  const app = Fastify({ ...fastifyOptions, logger: false });
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store").header("Vary", "Origin");
    if (req.headers.origin === config.origin) {
      reply.header("Access-Control-Allow-Origin", config.origin).header("Access-Control-Allow-Credentials", "true");
    }
  });
  app.setErrorHandler<FastifyError>((error, _req, reply) => {
    const status = error.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: "INVALID_REQUEST" });
    }
    return reply.code(500).send({ error: "INTERNAL_SERVER_ERROR" });
  });
  registerAuthRoutes(app, config);
  registerInviteBetaTRPC(app, config, rateLimiter);
  registerRemoteMcpRoute(app, config);
  void app.register(async (server) => {
    await registerAgentWorkflowSSE(server, { inviteBeta: config, rateLimiter });
    await registerReportsRoutes(server, { inviteBeta: config });
    await registerWorkflowStatusRoute(server, { inviteBeta: config });
  });
  return app;
}
