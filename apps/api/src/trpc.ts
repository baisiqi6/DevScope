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
export const authenticatedProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.authMode !== "invite-beta-slice1") return next();
  const { principal } = ctx;
  if (principal?.kind !== "user") {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authentication required" });
  }
  return next({ ctx: { principal } });
});
export const router = t.router;
