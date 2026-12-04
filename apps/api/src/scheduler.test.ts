import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node-cron", () => ({ default: { schedule: vi.fn() } }));

vi.mock("@devscope/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devscope/db")>();
  return {
    ...actual,
    createDb: vi.fn(),
    createPipeline: vi.fn(),
    enqueueRestartableJob: vi.fn(),
  };
});

import {
  createDb, createPipeline, enqueueRestartableJob,
  GITHUB_DISCOVERY_JOB_KEY, GITHUB_DISCOVERY_SCHEDULED_JOB,
  GITHUB_TRENDING_SYNC_JOB_KEY, GITHUB_TRENDING_SCHEDULED_JOB,
} from "@devscope/db";
import cron from "node-cron";
import {
  enqueueGithubDiscovery, enqueueGithubTrendingSync, processPendingEmbeddings, refreshStaleRepositories, startScheduler,
} from "./scheduler";

function selectResult(rows: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue(rows),
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
      })),
    })),
  };
}

describe("scheduler collection outcome guards", () => {
  const database = {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createDb).mockReturnValue(database as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    [enqueueGithubDiscovery, GITHUB_DISCOVERY_SCHEDULED_JOB, GITHUB_DISCOVERY_JOB_KEY],
    [enqueueGithubTrendingSync, GITHUB_TRENDING_SCHEDULED_JOB, GITHUB_TRENDING_SYNC_JOB_KEY],
  ])("使用 system:scheduler 入队 %s，且不访问用户表", async (enqueue, type, idempotencyKey) => {
    vi.mocked(enqueueRestartableJob).mockResolvedValue({ job: { id: 1 } as never, enqueued: true });

    await enqueue();

    expect(enqueueRestartableJob).toHaveBeenCalledWith(database, expect.objectContaining({
      principalKind: "system", principalKey: "system:scheduler", source: "scheduled",
      type, idempotencyKey,
    }));
    expect(vi.mocked(enqueueRestartableJob).mock.calls[0]?.[1]).not.toHaveProperty("userId");
    expect(database.select).not.toHaveBeenCalled();
    expect(database.insert).not.toHaveBeenCalled();
    expect(database.update).not.toHaveBeenCalled();
  });

  it("刷新采集 failed 时不执行仓库状态副作用", async () => {
    vi.stubEnv("API_AUTH_MODE", "invite-beta");
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", "synthetic-system-token");
    vi.stubEnv("GITHUB_TOKEN", "synthetic-legacy-token");
    database.select.mockReturnValueOnce(selectResult([{ id: 1, fullName: "owner/repo" }]) as never);
    const runQuick = vi.fn().mockResolvedValue({ status: "failed", error: "commit failed" });
    vi.mocked(createPipeline).mockReturnValueOnce({ runQuick } as never);
    vi.useFakeTimers();

    const operation = refreshStaleRepositories();
    await vi.advanceTimersByTimeAsync(2_000);
    await operation;

    expect(createPipeline).toHaveBeenCalledWith(database, {
      githubToken: "synthetic-system-token", allowEnvFallback: false, publicOnly: true, skipEmbeddings: true,
    });
    expect(runQuick).toHaveBeenCalledWith({ repo: "owner/repo" });
    expect(database.update).not.toHaveBeenCalled();
  });

  it("内测刷新缺少系统凭据时跳过采集", async () => {
    vi.stubEnv("API_AUTH_MODE", "invite-beta");
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", "synthetic-legacy-token");
    const warn = vi.spyOn(console, "warn");
    try {
      await refreshStaleRepositories();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("SYSTEM_GITHUB_TOKEN"));
      expect(database.select).not.toHaveBeenCalled();
      expect(createPipeline).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["invite-beta", "single-user", 0],
    ["single-user", "invite-beta", 1],
  ] as const)("定时刷新使用显式 %s，即使环境变量为 %s", async (authMode, envMode, selectCount) => {
    vi.stubEnv("API_AUTH_MODE", envMode);
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", undefined);
    database.select.mockReturnValue(selectResult([]));

    startScheduler({ authMode });
    const refresh = vi.mocked(cron.schedule).mock.calls.find(([expression]) => expression === "0 2 * * *")?.[1];
    if (typeof refresh !== "function") throw new Error("Expected a scheduled refresh");
    const now = new Date();
    await refresh({ date: now, dateLocalIso: now.toISOString(), triggeredAt: now });

    expect(database.select).toHaveBeenCalledTimes(selectCount);
  });

  it("embedding 只有 applied 才算成功，stale 后不执行额外写入", async () => {
    vi.stubEnv("SYSTEM_GITHUB_TOKEN", "synthetic-system-token");
    vi.stubEnv("GITHUB_TOKEN", "synthetic-legacy-token");
    const version = new Date("2026-08-18T00:00:00.123Z");
    database.select.mockReturnValueOnce(selectResult([{
      id: 1,
      fullName: "owner/repo",
      updatedAt: version,
    }]) as never);
    const runEmbeddingsInBackground = vi.fn().mockResolvedValue({ status: "stale" });
    vi.mocked(createPipeline).mockReturnValueOnce({ runEmbeddingsInBackground } as never);
    vi.useFakeTimers();

    const operation = processPendingEmbeddings();
    await vi.advanceTimersByTimeAsync(1_000);
    await operation;

    expect(createPipeline).toHaveBeenCalledWith(database);
    expect(runEmbeddingsInBackground).toHaveBeenCalledWith(1, version);
    expect(database.update).not.toHaveBeenCalled();
  });
});
