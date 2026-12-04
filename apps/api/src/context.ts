import type { Db } from "@devscope/db";
import { TRPCError } from "@trpc/server";
import type { CreateFastifyContextOptions } from "@trpc/server/adapters/fastify";
import { findCurrentUserId, getOrCreateCurrentUserId } from "./current-user";

export interface SessionPrincipal {
  kind: "user";
  userId: number;
  role: "member" | "admin";
  name: string | null;
  sessionId: number;
  csrfTokenHash: string;
}

export interface Context extends Pick<CreateFastifyContextOptions, "req" | "res"> {
  db: Db;
  authMode?: "single-user" | "invite-beta";
  principal?: SessionPrincipal | null;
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
