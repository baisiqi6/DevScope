import type { Db } from "@devscope/db";
import { TRPCError } from "@trpc/server";
import type { CreateFastifyContextOptions } from "@trpc/server/adapters/fastify";
import { getOrCreateCurrentUserId } from "./current-user";

export interface SessionPrincipal {
  kind: "user";
  userId: number;
  role: "member" | "admin";
  sessionId: number;
  csrfTokenHash: string;
}

export interface Context extends Pick<CreateFastifyContextOptions, "req" | "res"> {
  db: Db;
  authMode?: "single-user" | "invite-beta-slice1";
  principal?: SessionPrincipal | null;
}

export async function resolveRequestUserId(ctx: Context): Promise<number> {
  if (ctx.authMode === "invite-beta-slice1") {
    if (ctx.principal?.kind !== "user") {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
    }
    return ctx.principal.userId;
  }
  return getOrCreateCurrentUserId(ctx.db);
}
