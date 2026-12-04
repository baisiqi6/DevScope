import {
  GitHubCredentialDecryptError,
  isRealGitHubRepository,
  repositories,
  resolveActiveGitHubCredential,
  userWatchedRepositories,
  type createGitHubCollector,
  type createPipeline,
  type Db,
  type runAgentWorkflow,
} from "@devscope/db";
import type { BGEEmbeddingProvider, createAI } from "@devscope/ai";
import { and, eq } from "drizzle-orm";
import type { PrincipalRateLimiter, RateLimitBucket } from "./rate-limit";
import { TRPCError } from "@trpc/server";
import type { CreateFastifyContextOptions } from "@trpc/server/adapters/fastify";
import { findCurrentUserId, getOrCreateCurrentUserId } from "./current-user";

export interface SessionPrincipal {
  kind: "user";
  authMethod: "session";
  userId: number;
  role: "member" | "admin";
  name: string | null;
  sessionId: number;
  csrfTokenHash: string;
}

export interface PatPrincipal {
  kind: "user";
  authMethod: "pat";
  userId: number;
  role: "member" | "admin";
  name: string | null;
  patId: number;
  patScope: "read" | "write";
}

export type RequestPrincipal = SessionPrincipal | PatPrincipal;

export interface RotatedSession {
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
  now: Date;
}

export interface ExternalServicesOverrides {
  createGitHubCollector?: (
    ...args: Parameters<typeof createGitHubCollector>
  ) => Pick<ReturnType<typeof createGitHubCollector>, "getFollowing" | "getRepositoryStats">;
  createPipeline?: (
    ...args: Parameters<typeof createPipeline>
  ) => Pick<ReturnType<typeof createPipeline>, "run" | "runEmbeddingsInBackground">;
  getAI?: () => Pick<ReturnType<typeof createAI>, "structuredComplete" | "complete">;
  createEmbedder?: () => Pick<BGEEmbeddingProvider, "embed">;
  runAgentWorkflow?: typeof runAgentWorkflow;
}

export interface Context extends Pick<CreateFastifyContextOptions, "req" | "res"> {
  db: Db;
  authMode?: "single-user" | "invite-beta";
  principal?: RequestPrincipal | null;
  sessionToken?: string;
  sessionPepper?: string;
  now?: () => Date;
  credentialEncryptionKey?: string | Buffer;
  rateLimiter?: PrincipalRateLimiter;
  externalServices?: ExternalServicesOverrides;
  onSessionRotated?: (rotated: RotatedSession) => void;
}

export async function resolveRequestUserId(ctx: Context): Promise<number> {
  if (ctx.authMode === "invite-beta") {
    if (ctx.principal?.kind !== "user") {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
    }
    return ctx.principal.userId;
  }
  return getOrCreateCurrentUserId(ctx.db);
}

export async function resolveOptionalRequestUserId(ctx: Context): Promise<number | null> {
  return ctx.authMode === "invite-beta" ? resolveRequestUserId(ctx) : findCurrentUserId(ctx.db);
}

export async function resolveUserGitHubTokenForRequest(ctx: Context, userId: number): Promise<string | undefined> {
  if (ctx.authMode !== "invite-beta") return undefined;
  if (await resolveRequestUserId(ctx) !== userId) throw new TRPCError({ code: "FORBIDDEN" });

  if (ctx.credentialEncryptionKey !== undefined) {
    const credential = await resolveActiveGitHubCredential(ctx.db, {
      userId, encryptionKey: ctx.credentialEncryptionKey, now: ctx.now?.(),
    }).catch((error: unknown) => {
      if (error instanceof GitHubCredentialDecryptError) return null;
      throw error;
    });
    if (credential?.accessToken.trim()) return credential.accessToken;
  }
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: "GitHub credential required" });
}

export async function enforceBetaQuota(ctx: Context, bucket: RateLimitBucket, path: string): Promise<void> {
  if (ctx.authMode !== "invite-beta") return;
  const { principal, rateLimiter } = ctx;
  if (!principal) throw new TRPCError({ code: "UNAUTHORIZED" });
  if (!rateLimiter) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  if (rateLimiter.consume(principal.userId, bucket)) return;

  await rateLimiter.auditExceeded(ctx.db, principal, bucket, path);
  throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Rate limit exceeded" });
}

export async function requireWatchedRepositoryByFullName(
  db: Db,
  userId: number,
  fullName: string,
): Promise<number> {
  const [association] = await db
    .select({ repoId: userWatchedRepositories.repoId })
    .from(userWatchedRepositories)
    .innerJoin(repositories, eq(repositories.id, userWatchedRepositories.repoId))
    .where(and(
      eq(userWatchedRepositories.userId, userId),
      eq(repositories.fullName, fullName),
      eq(userWatchedRepositories.isArchived, false),
      isRealGitHubRepository,
    ))
    .limit(1);
  if (!association) {
    throw new TRPCError({ code: "NOT_FOUND", message: `Repository ${fullName} not found` });
  }
  return association.repoId;
}
