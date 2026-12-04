/**
 * @package @devscope/api
 * @description tRPC 配置
 *
 * 初始化 tRPC 实例，配置请求上下文。
 *
 * @module trpc
 */

import { initTRPC, TRPCError } from "@trpc/server";
import type { Context } from "./context";

const t = initTRPC.context<Context>().create();

export const publicProcedure = t.procedure;
export const authenticatedProcedure = publicProcedure.use(({ ctx, type, next }) => {
  if (ctx.authMode !== "invite-beta") return next();
  const { principal } = ctx;
  if (principal?.kind !== "user") {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  if (type === "mutation" && principal.authMethod === "pat" && principal.patScope !== "write") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Write scope required" });
  }
  return next({ ctx: { principal } });
});

export const sessionOnlyProcedure = authenticatedProcedure.use(({ ctx, next }) => {
  if (ctx.authMode !== "invite-beta" || !ctx.sessionPepper) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Not available in single-user mode" });
  }
  if (ctx.principal?.authMethod !== "session") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Web session required" });
  }
  return next({ ctx: { principal: ctx.principal, sessionPepper: ctx.sessionPepper } });
});

export const adminProcedure = sessionOnlyProcedure.use(({ ctx, next }) => {
  if (ctx.principal.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Administrator required" });
  }
  return next();
});

export const maintenanceAdminProcedure = authenticatedProcedure.use(({ ctx, next }) => {
  if (ctx.authMode === "invite-beta" &&
      (ctx.principal?.authMethod !== "session" || ctx.principal.role !== "admin")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Administrator session required" });
  }
  return next();
});

export const router = t.router;
