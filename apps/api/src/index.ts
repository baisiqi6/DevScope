/**
 * @package @devscope/api
 * @description API 服务器入口
 *
 * 基于 Fastify 和 tRPC 的后端 API 服务器。
 *
 * @module index
 */

// 必须先加载环境变量，再求值会初始化数据库连接池的模块。
import "./env";
import { buildApiApp } from "./app";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { startScheduler } from "./scheduler";
import { resolveApiAppOptions } from "./startup-config";
import {
  assertStorageModeStartupConsistency,
  assertTechnologyStackStorageModeSupported,
  closeDb,
  createDb,
  parseTechnologyStackStorageMode,
  reconcileStaleExecutions,
  TECHNOLOGY_STACK_SUPPORTED_MODES,
} from "@devscope/db";

// ============================================================================
// 服务器初始化
// ============================================================================

assertTechnologyStackStorageModeSupported(
  parseTechnologyStackStorageMode(process.env.TECHNOLOGY_STACK_STORAGE_MODE),
  // Phase C 终态 revision：cleanup 已执行，仅支持 legacy_cleaned
  // （TECHNOLOGY_STACK_SUPPORTED_MODES 单一来源）
  TECHNOLOGY_STACK_SUPPORTED_MODES,
);

// ============================================================================
// 服务器启动
// ============================================================================

/**
 * 启动服务器
 * @description 监听指定端口，启动 API 服务
 */
const start = async () => {
  try {
    const db = createDb();
    const appOptions = resolveApiAppOptions(process.env, db);
    const fastify = buildApiApp(appOptions);
    await fastify.ready();

    // 检查环境变量配置
    const hasGitHubToken = !!process.env.GITHUB_TOKEN;
    const hasDbUrl = !!process.env.DATABASE_URL;
    const hasAnalysisKey = !!(
      process.env.OPENAI_COMPATIBLE_API_KEY || process.env.DEEPSEEK_API_KEY
    );
    const hasSiliconFlowKey = !!process.env.SILICONFLOW_API_KEY;
    const hasBgeApiUrl = !!process.env.BGE_API_URL;
    const hasBgeModelName = !!process.env.BGE_MODEL_NAME;

    console.log("=".repeat(50));
    // 启动一致性：缺表/cleaned+legacy/未回填组合 fail closed（Phase B 分层检查）。
    // 使用独立短连接，避免关闭 tRPC 请求共享的连接池。
    {
      const startupPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      const startupDb = drizzle(startupPool);
      try {
        await assertStorageModeStartupConsistency(
          startupDb,
          parseTechnologyStackStorageMode(process.env.TECHNOLOGY_STACK_STORAGE_MODE),
        );
      } catch (error) {
        console.error("[Startup] 存储模式一致性检查失败：", error instanceof Error ? error.message : error);
        await startupPool.end().catch(() => undefined);
        process.exit(1);
      }
      await startupPool.end().catch(() => undefined);
    }

    console.log("🔧 环境变量检查:");
    console.log(`  API_AUTH_MODE: ${appOptions.mode}`);
    console.log(`  GITHUB_TOKEN: ${hasGitHubToken ? "✅ 已配置" : "❌ 未配置"}`);
    console.log(`  DATABASE_URL: ${hasDbUrl ? "✅ 已配置" : "❌ 未配置"}`);
    console.log(`  AI_API_KEY: ${hasAnalysisKey ? "✅ 已配置" : "❌ 未配置"}`);
    console.log(`  SILICONFLOW_API_KEY: ${hasSiliconFlowKey ? "✅ 已配置" : "❌ 未配置"}`);
    console.log(`  BGE_API_URL: ${hasBgeApiUrl ? "✅ 已配置" : "❌ 未配置"} ${hasBgeApiUrl ? `(${process.env.BGE_API_URL})` : ""}`);
    console.log(`  BGE_MODEL_NAME: ${hasBgeModelName ? "✅ 已配置" : "❌ 未配置"} ${hasBgeModelName ? `(${process.env.BGE_MODEL_NAME})` : ""}`);
    console.log("=".repeat(50));

    // 启动前清理僵尸 execution（不阻断启动）
    try {
      const staleMinutes = Number(process.env.WORKFLOW_STALE_MINUTES) || 30;
      const count = await reconcileStaleExecutions(db, { staleMinutes });
      if (count > 0) {
        console.log(`[Reconciliation] 标记 ${count} 条僵尸执行为 failed`);
      }
    } catch (e) {
      console.warn("[Reconciliation] 启动清理失败，不阻断启动:", e);
    }

    /** 从环境变量读取端口，默认 3100 */
    const port = Number(process.env.PORT || process.env.API_PORT) || 3100;
    /** 监听所有网络接口 */
    await fastify.listen({ port, host: "0.0.0.0" });
    console.log(`🚀 API Server listening on port ${port}`);

    // 优雅关闭
    const shutdown = async () => {
      console.log("[Server] Shutting down...");
      await fastify.close();
      await closeDb();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);

    // 启动定时调度器（通过环境变量控制）
    if (process.env.ENABLE_SCHEDULER === "true") {
      startScheduler({ authMode: appOptions.mode });
    } else {
      console.log("[Scheduler] ⏭️ 调度器未启用 (设置 ENABLE_SCHEDULER=true 启用)");
    }
  } catch (err) {
    console.error("[Startup] API 启动失败:", err);
    await closeDb().catch((error) => console.error("[Startup] 关闭数据库连接池失败:", error));
    process.exit(1);
  }
};

start();
