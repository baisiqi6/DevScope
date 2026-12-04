/**
 * DevScope 后台 Worker 入口。
 */

import "./env";
import { hostname } from "node:os";
import {
  assertStorageModeStartupConsistency,
  assertTechnologyStackStorageModeSupported,
  closeDb,
  createDb,
  parseCredentialEncryptionKey,
  parseTechnologyStackStorageMode,
  TECHNOLOGY_STACK_SUPPORTED_MODES,
} from "@devscope/db";
import { runWorker } from "./worker";

assertTechnologyStackStorageModeSupported(
  parseTechnologyStackStorageMode(process.env.TECHNOLOGY_STACK_STORAGE_MODE),
  // Phase C 终态 revision：cleanup 已执行，仅支持 legacy_cleaned
  // （TECHNOLOGY_STACK_SUPPORTED_MODES 单一来源）
  TECHNOLOGY_STACK_SUPPORTED_MODES,
);

const rawAuthMode = process.env.WORKER_AUTH_MODE ?? process.env.API_AUTH_MODE ?? "single-user";
if (rawAuthMode !== "single-user" && rawAuthMode !== "invite-beta") {
  throw new Error("WORKER_AUTH_MODE or API_AUTH_MODE must be single-user or invite-beta");
}
const inviteBeta = rawAuthMode === "invite-beta";
const credentialEncryptionKey = inviteBeta
  ? parseCredentialEncryptionKey(process.env.GITHUB_CREDENTIAL_ENCRYPTION_KEY ?? "")
  : undefined;
const db = createDb();

// 启动一致性：缺表/cleaned+legacy/未回填组合 fail closed（Phase B 分层检查）。
// 必须 await：fire-and-forget 会让 runWorker 在检查完成前领取任务。
try {
  await assertStorageModeStartupConsistency(
    db,
    parseTechnologyStackStorageMode(process.env.TECHNOLOGY_STACK_STORAGE_MODE),
  );
} catch (error) {
  console.error("[Startup] 存储模式一致性检查失败：", error instanceof Error ? error.message : error);
  process.exit(1);
}

const workerId = process.env.WORKER_ID || `${hostname()}:${process.pid}`;
let stopping = false;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[Worker] 收到 ${signal}，将在当前任务结束后退出`);
    stopping = true;
  });
}

try {
  console.log(`[Worker] 启动 ${workerId}`);
  await runWorker(
    db,
    {
      workerId,
      credentialEncryptionKey,
      allowEnvGitHubFallback: !inviteBeta,
      pollIntervalMs: readPositiveInteger("WORKER_POLL_INTERVAL_MS", 5_000),
      leaseDurationMs: readPositiveInteger("WORKER_LEASE_DURATION_MS", 5 * 60_000),
      recoveryIntervalMs: readPositiveInteger("WORKER_RECOVERY_INTERVAL_MS", 60_000),
      retryDelayMs: readPositiveInteger("WORKER_RETRY_DELAY_MS", 60_000),
    },
    () => stopping
  );
} catch (error) {
  console.error("[Worker] 运行失败:", error);
  process.exitCode = 1;
} finally {
  await closeDb();
  console.log("[Worker] 已退出");
}

function readPositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
