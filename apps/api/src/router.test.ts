/**
 * @package @devscope/api
 * @description tRPC 路由单元测试
 *
 * 测试 tRPC 路由的功能，包括：
 * - 健康检查接口
 * - 问候接口
 * - 仓库分析接口（mock AI 服务）
 *
 * @module router.test
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

// ============================================================================
// Mock AI 服务
// ============================================================================

// Mock @devscope/ai 模块
vi.mock("@devscope/ai", () => {
  const mockStructuredComplete = vi.fn();
  const mockComplete = vi.fn();
  const mockEmbed = vi.fn();

  class MockEmbeddingProvider {
    embed = mockEmbed;
  }

  return {
    createAI: vi.fn(() => ({
      structuredComplete: mockStructuredComplete,
      complete: mockComplete,
    })),
    BGEEmbeddingProvider: MockEmbeddingProvider,
    __mockStructuredComplete: mockStructuredComplete,
    __mockComplete: mockComplete,
    __mockEmbed: mockEmbed,
  };
});

// Mock @devscope/db 模块
vi.mock("@devscope/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devscope/db")>();
  const mockGetRepositoryByFullName = vi.fn();
  const mockSemanticSearchRepoChunks = vi.fn();
  const mockListWorkflowReportsByRepository = vi.fn();
  const mockEnqueueRestartableJob = vi.fn();
  const mockGetReleasesByRepoId = vi.fn();
  const mockCreatePipeline = vi.fn();

  return {
    ...actual,
    createDb: vi.fn(() => ({
      select: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    })),
    getRepositoryByFullName: mockGetRepositoryByFullName,
    semanticSearchRepoChunks: mockSemanticSearchRepoChunks,
    listWorkflowReportsByRepository: mockListWorkflowReportsByRepository,
    enqueueRestartableJob: mockEnqueueRestartableJob,
    getReleasesByRepoId: mockGetReleasesByRepoId,
    createPipeline: mockCreatePipeline,
    users: { id: "users.id" },
    __mockGetRepositoryByFullName: mockGetRepositoryByFullName,
    __mockSemanticSearchRepoChunks: mockSemanticSearchRepoChunks,
    __mockListWorkflowReportsByRepository: mockListWorkflowReportsByRepository,
    __mockEnqueueRestartableJob: mockEnqueueRestartableJob,
    __mockGetReleasesByRepoId: mockGetReleasesByRepoId,
    __mockCreatePipeline: mockCreatePipeline,
  };
});

// ============================================================================
// 导入被测试的模块和 mock 函数
// ============================================================================

import {
  appRouter,
  resolveFollowingRepositoryMatch,
  type AppRouter,
} from "./router";
import { __mockStructuredComplete as mockStructuredComplete } from "@devscope/ai";
import { __mockComplete as mockComplete, __mockEmbed as mockEmbed } from "@devscope/ai";
import {
  __mockGetRepositoryByFullName as mockGetRepositoryByFullName,
  __mockSemanticSearchRepoChunks as mockSemanticSearchRepoChunks,
  __mockListWorkflowReportsByRepository as mockListWorkflowReportsByRepository,
  __mockEnqueueRestartableJob as mockEnqueueRestartableJob,
  __mockGetReleasesByRepoId as mockGetReleasesByRepoId,
  __mockCreatePipeline as mockCreatePipeline,
  userWatchedRepositories,
  repositories,
  repoChunks,
  users,
  isRealGitHubRepository,
} from "@devscope/db";

const createCaller = (db: any = createCurrentUserDb(7)) =>
  appRouter.createCaller({
    db,
    req: {} as any,
    res: {} as any,
  });

function createCurrentUserDb(userId: number, watched = true) {
  return {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        if (table === users) {
          return { limit: vi.fn().mockResolvedValue([{ id: userId }]) };
        }
        if (table === userWatchedRepositories) {
          const limit = vi.fn().mockResolvedValue(watched ? [{ repoId: 1 }] : []);
          return {
            where: vi.fn(() => ({ limit })),
            innerJoin: vi.fn(() => ({
              where: vi.fn(() => ({ limit })),
            })),
          };
        }
        throw new Error("unexpected table");
      }),
    })),
  };
}

function createCurrentUserDbWithoutUser() {
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue([]),
      })),
    })),
  };
}

// ============================================================================
// 测试套件
// ============================================================================

describe("appRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ========================================================================
  // 健康检查接口测试
  // ========================================================================

  describe("health", () => {
    it("应该返回服务状态", async () => {
      const caller = createCaller();

      const result = await caller.health();

      expect(result).toEqual({
        status: "ok",
        timestamp: expect.any(String),
      });

      // 验证 timestamp 是有效的 ISO 8601 格式
      expect(() => new Date(result.timestamp)).not.toThrow();
    });
  });

  describe("collectRepository", () => {
    it("原子采集失败时不创建关注关系也不启动 embedding", async () => {
      const runEmbeddingsInBackground = vi.fn();
      mockCreatePipeline.mockReturnValueOnce({
        run: vi.fn().mockResolvedValue({
          status: "failed",
          error: "snapshot commit failed",
          chunksCollected: 3,
        }),
        runEmbeddingsInBackground,
      });
      const db = createCurrentUserDb(7) as ReturnType<typeof createCurrentUserDb> & {
        insert: ReturnType<typeof vi.fn>;
      };
      db.insert = vi.fn();

      await expect(createCaller(db).collectRepository({
        repo: "owner/atomic-failure",
        skipEmbeddings: false,
      })).rejects.toThrow("snapshot commit failed");

      expect(db.insert).not.toHaveBeenCalled();
      expect(runEmbeddingsInBackground).not.toHaveBeenCalled();
    });
  });

  describe("getReleases", () => {
    it("将数据库 bigint Release ID 作为无损十进制字符串返回", async () => {
      mockGetReleasesByRepoId.mockResolvedValueOnce([{
        id: 9007199254740993n,
        repoId: 1,
        tagName: "v1.0.0",
        name: "v1.0.0",
        body: null,
        author: "maintainer",
        createdAt: new Date("2026-08-17T00:00:00Z"),
        publishedAt: new Date("2026-08-17T00:00:00Z"),
        url: "https://api.github.com/repos/owner/repo/releases/2147483648",
        htmlUrl: "https://github.com/owner/repo/releases/tag/v1.0.0",
        zipUrl: null,
        tarUrl: null,
        assets: [],
        isPrerelease: false,
        fetchedAt: new Date("2026-08-17T00:00:00Z"),
      }]);

      const result = await createCaller().getReleases({ repoId: 1, limit: 5 });

      expect(result[0].id).toBe("9007199254740993");
    });

    it("拒绝读取未关注仓库的 Release", async () => {
      await expect(createCaller(createCurrentUserDb(7, false)).getReleases({ repoId: 1 }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(mockGetReleasesByRepoId).not.toHaveBeenCalled();
    });
  });

  describe("updateRepoPriority", () => {
    it("只对当前用户未归档的关注行更新优先级", async () => {
      const returning = vi.fn().mockResolvedValueOnce([{ repoId: 2 }]).mockResolvedValueOnce([]);
      const where = vi.fn((_condition: SQL) => ({ returning }));
      const set = vi.fn(() => ({ where }));
      const update = vi.fn(() => ({ set }));
      const caller = createCaller({ ...createCurrentUserDb(7), update });

      await expect(caller.updateRepoPriority({ repoId: 2, priority: 100 }))
        .resolves.toEqual({ success: true, repoId: 2, priority: 100 });
      expect(update).toHaveBeenCalledWith(userWatchedRepositories);
      expect(set).toHaveBeenCalledWith({ priority: 100, updatedAt: expect.any(Date) });
      expect(new PgDialect().sqlToQuery(where.mock.calls[0][0])).toMatchObject({
        sql: expect.stringMatching(/"user_id" = \$1.*"repo_id" = \$2.*"is_archived" = \$3/),
        params: [7, 2, false],
      });
      await expect(caller.updateRepoPriority({ repoId: 3, priority: 5 })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller.updateRepoPriority({ repoId: 2, priority: 101 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(update).toHaveBeenCalledTimes(2);
    });
  });

  // ========================================================================
  // 问候接口测试
  // ========================================================================

  describe("greet", () => {
    it("应该返回问候消息", async () => {
      const caller = createCaller();

      const result = await caller.greet({ name: "DevScope" });

      expect(result).toEqual({
        message: "Hello, DevScope!",
      });
    });

    it("应该验证输入参数", async () => {
      const caller = createCaller();

      // 缺少 name 参数应该抛出错误
      await expect(caller.greet({} as any)).rejects.toThrow();
    });

    it("应该支持任意字符串作为名字", async () => {
      const caller = createCaller();

      const result1 = await caller.greet({ name: "世界" });
      const result2 = await caller.greet({ name: "123" });
      const result3 = await caller.greet({ name: "test@example.com" });

      expect(result1.message).toBe("Hello, 世界!");
      expect(result2.message).toBe("Hello, 123!");
      expect(result3.message).toBe("Hello, test@example.com!");
    });
  });

  // ========================================================================
  // 仓库分析接口测试
  // ========================================================================

  describe("analyzeRepository", () => {
    it("应该成功分析仓库并返回结构化数据", async () => {
      // Mock AI 服务返回
      const mockAnalysisResult = {
        healthScore: 85,
        activityLevel: "high" as const,
        keyMetrics: {
          starsGrowthRate: 15.5,
          issueResolutionRate: 92,
          contributorDiversityScore: 78,
        },
        riskFactors: [
          {
            category: "technical",
            description: "部分代码需要重构",
            severity: 5,
          },
        ],
        opportunities: [
          {
            category: "性能优化",
            description: "引入缓存可提升响应速度",
            potential: 8,
          },
        ],
        recommendation: "invest" as const,
        summary: "这是一个健康的项目，值得投资。",
      };

      mockStructuredComplete.mockResolvedValue(mockAnalysisResult);

      const caller = createCaller();

      const result = await caller.analyzeRepository({
        owner: "vercel",
        repo: "next.js",
      });

      // 验证返回的结构化数据
      expect(result).toEqual(mockAnalysisResult);

      // 验证 AI 服务被正确调用
      expect(mockStructuredComplete).toHaveBeenCalledTimes(1);
      expect(mockStructuredComplete).toHaveBeenCalledWith(
        expect.stringContaining("GitHub 仓库: vercel/next.js"),
        expect.objectContaining({
          schema: expect.any(Object),
          toolName: "repository_analysis",
          temperature: 0.3,
        })
      );
    });

    it("应该在分析结果包含额外上下文时使用它", async () => {
      mockStructuredComplete.mockResolvedValue({
        healthScore: 75,
        activityLevel: "medium" as const,
        keyMetrics: {
          starsGrowthRate: 8.2,
          issueResolutionRate: 85,
          contributorDiversityScore: 65,
        },
        riskFactors: [],
        opportunities: [],
        recommendation: "watch" as const,
        summary: "项目状况良好，建议观望。",
      });

      const caller = createCaller();

      const result = await caller.analyzeRepository({
        owner: "facebook",
        repo: "react",
        context: "这是一个前端框架项目",
      });

      expect(result.healthScore).toBe(75);

      // 验证上下文被包含在提示词中
      expect(mockStructuredComplete).toHaveBeenCalledWith(
        expect.stringContaining("额外上下文:"),
        expect.any(Object)
      );
    });

    it("应该验证输入参数符合 Schema", async () => {
      const caller = createCaller();

      // 缺少必需参数
      await expect(
        caller.analyzeRepository({ owner: "test" } as any)
      ).rejects.toThrow();

      // repo 为空字符串
      await expect(
        caller.analyzeRepository({ owner: "test", repo: "" } as any)
      ).rejects.toThrow();
    });

    it("应该验证输出符合 Schema 约束", async () => {
      // Mock 返回无效数据（healthScore 超出范围）
      mockStructuredComplete.mockResolvedValue({
        healthScore: 150, // 超出 0-100 范围
        activityLevel: "high" as const,
        keyMetrics: {
          starsGrowthRate: 10,
          issueResolutionRate: 90,
          contributorDiversityScore: 80,
        },
        riskFactors: [],
        opportunities: [],
        recommendation: "invest" as const,
        summary: "Test",
      });

      const caller = createCaller();

      // tRPC 的 output 验证应该捕获无效数据
      await expect(
        caller.analyzeRepository({ owner: "test", repo: "repo" })
      ).rejects.toThrow();
    });

    it("应该处理 AI 服务错误", async () => {
      // Mock AI 服务抛出错误
      mockStructuredComplete.mockRejectedValue(
        new Error("AI service unavailable")
      );

      const caller = createCaller();

      await expect(
        caller.analyzeRepository({ owner: "test", repo: "test" })
      ).rejects.toThrow("AI service unavailable");
    });

    it("应该支持不同的仓库组合", async () => {
      const repositories = [
        { owner: "vuejs", repo: "vue" },
        { owner: "sveltejs", repo: "svelte" },
        { owner: "solid-js", repo: "solid" },
      ];

      mockStructuredComplete.mockResolvedValue({
        healthScore: 80,
        activityLevel: "medium" as const,
        keyMetrics: {
          starsGrowthRate: 10,
          issueResolutionRate: 85,
          contributorDiversityScore: 70,
        },
        riskFactors: [],
        opportunities: [],
        recommendation: "watch" as const,
        summary: "OK",
      });

      const caller = createCaller();

      // 测试多个仓库
      for (const repo of repositories) {
        const result = await caller.analyzeRepository(repo);

        expect(result.healthScore).toBe(80);
        expect(mockStructuredComplete).toHaveBeenCalledWith(
          expect.stringContaining(`GitHub 仓库: ${repo.owner}/${repo.repo}`),
          expect.any(Object)
        );
      }

      expect(mockStructuredComplete).toHaveBeenCalledTimes(3);
    });
  });

  // ========================================================================
  // 仓库健康报告历史测试
  // ========================================================================

  describe("getRepositoryHealthReports", () => {
    it("应该按当前用户和仓库返回最新报告摘要", async () => {
      const db = createCurrentUserDb(7);
      mockListWorkflowReportsByRepository.mockResolvedValue([
        {
          reportId: "report-2",
          executionId: "execution-2",
          summary: "最新报告",
          createdAt: new Date("2026-07-15T02:00:00.000Z"),
        },
        {
          reportId: "report-1",
          executionId: "execution-1",
          summary: null,
          createdAt: new Date("2026-07-14T02:00:00.000Z"),
        },
      ]);

      const result = await createCaller(db).getRepositoryHealthReports({
        repoFullName: "owner/repo",
      });

      expect(mockListWorkflowReportsByRepository).toHaveBeenCalledWith(
        db,
        "owner/repo",
        7
      );
      expect(result).toEqual([
        {
          reportId: "report-2",
          executionId: "execution-2",
          summary: "最新报告",
          createdAt: "2026-07-15T02:00:00.000Z",
        },
        {
          reportId: "report-1",
          executionId: "execution-1",
          summary: null,
          createdAt: "2026-07-14T02:00:00.000Z",
        },
      ]);
    });

    it("应该拒绝无效仓库名称", async () => {
      await expect(
        createCaller(createCurrentUserDb(7)).getRepositoryHealthReports({
          repoFullName: "invalid",
        })
      ).rejects.toThrow();

      expect(mockListWorkflowReportsByRepository).not.toHaveBeenCalled();
    });

    it("尚未初始化默认用户时应该返回空历史", async () => {
      const db = createCurrentUserDbWithoutUser();

      await expect(
        createCaller(db).getRepositoryHealthReports({
          repoFullName: "owner/repo",
        })
      ).resolves.toEqual([]);

      expect(mockListWorkflowReportsByRepository).not.toHaveBeenCalled();
    });
  });

  describe("startHealthAnalysis", () => {
    it("拒绝为当前用户未关联的仓库创建任务", async () => {
      const transaction = vi.fn();
      const db = {
        ...createCurrentUserDb(7, false),
        transaction,
      };

      await expect(createCaller(db).startHealthAnalysis({ repoFullName: "owner/repo" }))
        .rejects.toThrow("Repository owner/repo not found");
      expect(transaction).not.toHaveBeenCalled();
    });

    it("在同一事务中创建 pending execution 和持久任务", async () => {
      const insertValues = vi.fn().mockResolvedValue(undefined);
      const tx = { insert: vi.fn(() => ({ values: insertValues })) };
      const db = {
        ...createCurrentUserDb(7),
        transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
      };
      mockEnqueueRestartableJob.mockImplementation(async (_db, input) => ({
        enqueued: true,
        job: {
          payload: input.payload,
          status: "queued",
          createdAt: new Date(),
        },
      }));

      const result = await createCaller(db).startHealthAnalysis({ repoFullName: "owner/repo" });

      expect(result).toEqual({ executionId: expect.any(String), deduplicated: false });
      expect(mockEnqueueRestartableJob).toHaveBeenCalledWith(tx, expect.objectContaining({
        type: "analysis.health",
        idempotencyKey: "analysis:health:owner/repo",
        payload: {
          executionId: result.executionId,
          repoFullName: "owner/repo",
        },
      }));
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
        executionId: result.executionId,
        userId: 7,
        status: "pending",
        currentNode: "queued",
      }));
    });

    it("已有活跃任务时返回原 execution，不创建孤儿记录", async () => {
      const insertValues = vi.fn();
      const tx = { insert: vi.fn(() => ({ values: insertValues })) };
      const db = {
        ...createCurrentUserDb(7),
        transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
      };
      mockEnqueueRestartableJob.mockResolvedValue({
        enqueued: false,
        job: {
          payload: {
            executionId: "550e8400-e29b-41d4-a716-446655440000",
            repoFullName: "owner/repo",
          },
          status: "running",
        },
      });

      await expect(createCaller(db).startHealthAnalysis({ repoFullName: "owner/repo" }))
        .resolves.toEqual({
          executionId: "550e8400-e29b-41d4-a716-446655440000",
          deduplicated: true,
        });
      expect(insertValues).not.toHaveBeenCalled();
    });
  });

  // ========================================================================
  // 语义搜索接口测试
  // ========================================================================

  describe("semanticSearch", () => {
    // Mock 数据
    const mockRepository = {
      id: 1,
      fullName: "test/repo",
      name: "repo",
      owner: "test",
      description: "Test repository",
      url: "https://github.com/test/repo",
      stars: 1000,
      forks: 100,
      openIssues: 10,
      language: "TypeScript",
      license: "MIT",
      createdAt: new Date("2020-01-01"),
      updatedAt: new Date("2024-01-01"),
      lastFetchedAt: new Date("2024-01-01"),
    };

    const mockChunks = [
      {
        id: 1,
        repoId: 1,
        content: "Test chunk 1: This explains how to deploy the application.",
        chunkType: "readme" as const,
        sourceId: undefined,
        chunkIndex: 0,
        tokenCount: 10,
        createdAt: new Date("2024-01-01"),
      },
      {
        id: 2,
        repoId: 1,
        content: "Test chunk 2: Configuration options for production.",
        chunkType: "readme" as const,
        sourceId: undefined,
        chunkIndex: 1,
        tokenCount: 8,
        createdAt: new Date("2024-01-01"),
      },
    ];

    const mockEmbedding = [0.1, 0.2, 0.3];
    const mockAnswer = "Based on the documentation, you can deploy using Docker or Vercel.";

    beforeEach(() => {
      // 设置默认 mock 返回值
      mockGetRepositoryByFullName.mockResolvedValue(mockRepository);
      mockSemanticSearchRepoChunks.mockResolvedValue(mockChunks);
      mockEmbed.mockResolvedValue(mockEmbedding);
      mockComplete.mockResolvedValue(mockAnswer);
    });

    it("应该成功执行语义搜索并返回结果", async () => {
      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "How to deploy?",
        limit: 5,
        generateAnswer: true,
      });

      // 验证返回的结构
      expect(result.repository).toEqual({
        id: 1,
        fullName: "test/repo",
        name: "repo",
        owner: "test",
        description: "Test repository",
      });

      expect(result.chunks).toHaveLength(2);
      expect(result.chunks[0].content).toBe(mockChunks[0].content);
      expect(result.answer).toBe(mockAnswer);
      expect(result.duration).toBeGreaterThanOrEqual(0);

      // 验证函数调用
      expect(mockGetRepositoryByFullName).toHaveBeenCalledWith(
        expect.anything(), // db instance
        "test/repo"
      );
      expect(mockEmbed).toHaveBeenCalledWith("How to deploy?");
      expect(mockSemanticSearchRepoChunks).toHaveBeenCalledWith(
        expect.anything(), // db instance
        1, // repository id
        mockEmbedding,
        5 // limit
      );
      expect(mockComplete).toHaveBeenCalled();
    });

    it("拒绝搜索当前用户未关联的全局仓库", async () => {
      const caller = createCaller(createCurrentUserDb(7, false));

      await expect(caller.semanticSearch({
        repo: "test/repo",
        query: "How to deploy?",
      })).rejects.toThrow("Repository with ID 1 not found");
      expect(mockEmbed).not.toHaveBeenCalled();
    });

    it("应该在仓库不存在时抛出错误", async () => {
      mockGetRepositoryByFullName.mockResolvedValue(null);

      const caller = createCaller();

      await expect(
        caller.semanticSearch({
          repo: "nonexistent/repo",
          query: "test query",
        })
      ).rejects.toThrow("Repository nonexistent/repo not found");
    });

    it("应该验证仓库名称格式", async () => {
      const caller = createCaller();

      await expect(
        caller.semanticSearch({
          repo: "invalid-format",
          query: "test",
        })
      ).rejects.toThrow("Invalid repository format");
    });

    it("应该验证输入参数", async () => {
      const caller = createCaller();

      // 空 repo
      await expect(
        caller.semanticSearch({ repo: "", query: "test" } as any)
      ).rejects.toThrow();

      // 空 query
      await expect(
        caller.semanticSearch({ repo: "test/repo", query: "" } as any)
      ).rejects.toThrow();

      // limit 超出范围
      await expect(
        caller.semanticSearch({ repo: "test/repo", query: "test", limit: 50 } as any)
      ).rejects.toThrow();
    });

    it("应该支持禁用 AI 回答生成", async () => {
      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "test query",
        limit: 3,
        generateAnswer: false,
      });

      expect(result.chunks).toHaveLength(2);
      expect(result.answer).toBeUndefined();
      expect(mockComplete).not.toHaveBeenCalled();
    });

    it("应该处理空搜索结果", async () => {
      mockSemanticSearchRepoChunks.mockResolvedValue([]);

      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "test query",
        generateAnswer: false,
      });

      expect(result.chunks).toHaveLength(0);
      expect(result.answer).toBeUndefined();
    });

    it("应该在生成 AI 回答时跳过空结果", async () => {
      mockSemanticSearchRepoChunks.mockResolvedValue([]);

      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "test query",
        generateAnswer: true,
      });

      expect(result.chunks).toHaveLength(0);
      expect(result.answer).toBeUndefined();
      expect(mockComplete).not.toHaveBeenCalled();
    });

    it("应该验证输出 Schema 约束", async () => {
      // 注意：tRPC 的输出验证会在运行时验证，如果 mock 返回无效的 chunkType
      // tRPC 会抛出 ZodError。这里我们只验证有效数据的情况。

      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "test",
        generateAnswer: false,
      });

      // 验证返回值符合 Schema 结构
      expect(result).toHaveProperty("repository");
      expect(result).toHaveProperty("chunks");
      expect(result).toHaveProperty("duration");
      expect(Array.isArray(result.chunks)).toBe(true);
    });

    it("应该返回正确的耗时统计", async () => {
      const caller = createCaller();

      const result = await caller.semanticSearch({
        repo: "test/repo",
        query: "test query",
        limit: 5,
      });

      expect(result.duration).toBeGreaterThanOrEqual(0);
      expect(result.duration).toBeLessThan(10000); // 应该在 10 秒内完成
    });

    it("应该支持自定义返回结果数量", async () => {
      const caller = createCaller();

      await caller.semanticSearch({
        repo: "test/repo",
        query: "test query",
        limit: 10,
      });

      expect(mockSemanticSearchRepoChunks).toHaveBeenCalledWith(
        expect.anything(),
        1,
        mockEmbedding,
        10 // 传入的 limit
      );
    });
  });

  // ========================================================================
  // Schema 验证测试
  // ========================================================================

  describe("Schema 验证", () => {
    it("应该正确验证所有必需字段", async () => {
      const caller = createCaller();

      // 测试 healthScore 边界值
      const testCases = [
        { healthScore: 0, shouldPass: true },
        { healthScore: 50, shouldPass: true },
        { healthScore: 100, shouldPass: true },
        { healthScore: -1, shouldPass: false },
        { healthScore: 101, shouldPass: false },
      ];

      for (const testCase of testCases) {
        mockStructuredComplete.mockResolvedValue({
          ...testCase,
          activityLevel: "medium" as const,
          keyMetrics: {
            starsGrowthRate: 10,
            issueResolutionRate: 85,
            contributorDiversityScore: 70,
          },
          riskFactors: [],
          opportunities: [],
          recommendation: "watch" as const,
          summary: "Test",
        });

        if (testCase.shouldPass) {
          const result = await caller.analyzeRepository({
            owner: "test",
            repo: "test",
          });
          expect(result.healthScore).toBe(testCase.healthScore);
        } else {
          await expect(
            caller.analyzeRepository({ owner: "test", repo: "test" })
          ).rejects.toThrow();
        }
      }
    });

    it("应该验证 activityLevel 枚举值", async () => {
      const validLevels = ["high", "medium", "low", "dead"] as const;
      const invalidLevel = "invalid" as const;

      // 测试有效值
      for (const level of validLevels) {
        mockStructuredComplete.mockResolvedValue({
          healthScore: 75,
          activityLevel: level,
          keyMetrics: {
            starsGrowthRate: 10,
            issueResolutionRate: 85,
            contributorDiversityScore: 70,
          },
          riskFactors: [],
          opportunities: [],
          recommendation: "watch" as const,
          summary: "Test",
        });

        const caller = createCaller();
        const result = await caller.analyzeRepository({
          owner: "test",
          repo: "test",
        });
        expect(result.activityLevel).toBe(level);
      }

      // 测试无效值（需要在 AI 返回后被 Zod 验证拒绝）
      mockStructuredComplete.mockResolvedValue({
        healthScore: 75,
        activityLevel: invalidLevel as any,
        keyMetrics: {
          starsGrowthRate: 10,
          issueResolutionRate: 85,
          contributorDiversityScore: 70,
        },
        riskFactors: [],
        opportunities: [],
        recommendation: "watch" as const,
        summary: "Test",
      });

      const caller = createCaller();
      await expect(
        caller.analyzeRepository({ owner: "test", repo: "test" })
      ).rejects.toThrow();
    });

    it("应该验证 keyMetrics 字段约束", async () => {
      // 测试 issueResolutionRate 边界
      const testCases = [
        { rate: 0, shouldPass: true },
        { rate: 50, shouldPass: true },
        { rate: 100, shouldPass: true },
        { rate: -1, shouldPass: false },
        { rate: 101, shouldPass: false },
      ];

      for (const testCase of testCases) {
        mockStructuredComplete.mockResolvedValue({
          healthScore: 75,
          activityLevel: "medium" as const,
          keyMetrics: {
            starsGrowthRate: 10,
            issueResolutionRate: testCase.rate,
            contributorDiversityScore: 70,
          },
          riskFactors: [],
          opportunities: [],
          recommendation: "watch" as const,
          summary: "Test",
        });

        const caller = createCaller();

        if (testCase.shouldPass) {
          const result = await caller.analyzeRepository({
            owner: "test",
            repo: "test",
          });
          expect(result.keyMetrics.issueResolutionRate).toBe(testCase.rate);
        } else {
          await expect(
            caller.analyzeRepository({ owner: "test", repo: "test" })
          ).rejects.toThrow();
        }
      }
    });

    it("应该验证 riskFactors 数组约束", async () => {
      // 测试 severity 边界值
      mockStructuredComplete.mockResolvedValue({
        healthScore: 75,
        activityLevel: "medium" as const,
        keyMetrics: {
          starsGrowthRate: 10,
          issueResolutionRate: 85,
          contributorDiversityScore: 70,
        },
        riskFactors: [
          {
            category: "technical",
            description: "描述",
            severity: 1, // 最小值
          },
          {
            category: "community",
            description: "描述",
            severity: 10, // 最大值
          },
        ],
        opportunities: [],
        recommendation: "watch" as const,
        summary: "Test",
      });

      const caller = createCaller();
      const result = await caller.analyzeRepository({
        owner: "test",
        repo: "test",
      });

      expect(result.riskFactors).toHaveLength(2);
      expect(result.riskFactors[0].severity).toBe(1);
      expect(result.riskFactors[1].severity).toBe(10);
    });

    it("应该验证 recommendation 枚举值", async () => {
      const validRecommendations = ["invest", "watch", "avoid"] as const;

      for (const rec of validRecommendations) {
        mockStructuredComplete.mockResolvedValue({
          healthScore: 75,
          activityLevel: "medium" as const,
          keyMetrics: {
            starsGrowthRate: 10,
            issueResolutionRate: 85,
            contributorDiversityScore: 70,
          },
          riskFactors: [],
          opportunities: [],
          recommendation: rec,
          summary: "Test",
        });

        const caller = createCaller();
        const result = await caller.analyzeRepository({
          owner: "test",
          repo: "test",
        });
        expect(result.recommendation).toBe(rec);
      }
    });
  });
});

describe("resolveFollowingRepositoryMatch", () => {
  it("同名行属于不同稳定 ID 时 fail closed", () => {
    expect(() => resolveFollowingRepositoryMatch(
      [{ id: 2, githubRepositoryId: "456", fullName: "new-owner/repo" }],
      { githubRepositoryId: "123", fullName: "new-owner/repo" },
    )).toThrow(/identity conflict/i);
  });

  it("ID 与 fullName 分别命中不同实体时 fail closed", () => {
    expect(() => resolveFollowingRepositoryMatch([
      { id: 1, githubRepositoryId: "123", fullName: "old-owner/repo" },
      { id: 2, githubRepositoryId: "456", fullName: "new-owner/repo" },
    ], {
      githubRepositoryId: "123",
      fullName: "new-owner/repo",
    })).toThrow(/identity conflict/i);
  });

  it("允许给唯一同名 legacy 行附加关注关系", () => {
    expect(resolveFollowingRepositoryMatch(
      [{ id: 1, githubRepositoryId: null, fullName: "owner/repo" }],
      { githubRepositoryId: "123", fullName: "owner/repo" },
    )).toEqual({ id: 1, githubRepositoryId: null, fullName: "owner/repo" });
  });
});

// ============================================================================
// 类型测试
// ============================================================================

describe("AppRouter 类型", () => {
  it("应该正确导出 AppRouter 类型", () => {
    // 这是一个编译时类型检查
    type AppRouterType = AppRouter;

    // 验证类型包含我们期望的路由
    const _routerShape: AppRouterType = {
      health: expect.any(Function),
      greet: expect.any(Function),
      analyzeRepository: expect.any(Function),
      semanticSearch: expect.any(Function),
    };
  });
});

// ============================================================================
// Phase B：正向条件收敛站点（githubRepositoryId IS NOT NULL 谓词）
// ============================================================================

describe("正向条件（Phase B 收敛站点）", () => {
  function createCaptureDb(opts: { watched?: unknown[]; repoRows?: unknown[] } = {}) {
    const capturedWhere: unknown[][] = [];
    const capturedJoins: SQL[] = [];
    const capturedOrderBy: SQL[][] = [];
    const watchedRows = opts.watched ?? [{ repoId: 1, notes: null, starredAt: null }];
    const repoRows = opts.repoRows ?? [];
    const builderFor = (table: unknown) => {
      const b: any = {
        from: vi.fn((t: unknown) => b),
        where: vi.fn((...args: unknown[]) => {
          capturedWhere.push(args);
          return b;
        }),
        innerJoin: vi.fn((_table: unknown, condition: SQL) => {
          capturedJoins.push(condition);
          return b;
        }),
        orderBy: vi.fn((...args: SQL[]) => {
          capturedOrderBy.push(args);
          return b;
        }),
        offset: vi.fn(() => Promise.resolve(
          table === users ? [{ id: 7 }] : table === userWatchedRepositories ? watchedRows : repoRows,
        )),
        limit: vi.fn(() => ({ ...b, offset: vi.fn(() => Promise.resolve(repoRows)) })),
        then: (resolve: any, reject: any) =>
          Promise.resolve(table === users ? [{ id: 7 }] : table === userWatchedRepositories ? watchedRows : repoRows)
            .then(resolve, reject),
      };
      return b;
    };
    const db = {
      select: vi.fn(() => {
        let table: unknown = null;
        const outer: any = {
          from: vi.fn((t: unknown) => {
            table = t;
            return builderFor(t);
          }),
        };
        return outer;
      }),
      _capturedWhere: capturedWhere,
      _capturedJoins: capturedJoins,
      _capturedOrderBy: capturedOrderBy,
    };
    return db as any;
  }

  it("selects contribution signals and serializes dates for list, detail and ungrouped repositories", async () => {
    const signals = {
      openIssueCount: 0,
      openPrCount: 2,
      recentMergedPrCount: 5,
      recentExternalMergedPrCount: 1,
      latestMergedPrAt: "2026-08-18T00:00:00.000Z",
      aiPolicyFiles: ["AGENTS.md"],
      aiPolicyExcerpts: [{ path: "AGENTS.md", excerpt: "Review AI patches." }],
      contributionSignalsFetchedAt: "2026-08-19T00:00:00.000Z",
    };
    const row = {
      id: 1, fullName: "owner/repo", name: "repo", owner: "owner",
      url: "https://github.com/owner/repo", stars: 1, forks: 0, openIssues: 2,
      licenseStatus: "unknown" as const,
      ...signals,
      latestMergedPrAt: new Date(signals.latestMergedPrAt),
      contributionSignalsFetchedAt: new Date(signals.contributionSignalsFetchedAt),
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const listDb = createCaptureDb({ repoRows: [
      { ...row, priority: 42 }, { id: 2, priority: null, latestMergedPrAt: null, contributionSignalsFetchedAt: null },
    ] });
    const listCaller = createCaller(listDb);
    for (const response of [await listCaller.getRepositories(), await listCaller.groupsQuery.getUngroupedRepos()]) {
      expect(response).toMatchObject([
        { ...signals, priority: 42 }, { latestMergedPrAt: null, contributionSignalsFetchedAt: null, priority: 0 },
      ]);
    }
    expect(listDb.select.mock.calls.filter(([columns]: [object?]) => columns && "openIssues" in columns))
      .toEqual(Array.from({ length: 2 }, () => [expect.objectContaining(
        Object.fromEntries(Object.keys(signals).map((key) => [
          key, repositories[key as keyof typeof signals],
        ])),
      )]));

    const detailDb = createCurrentUserDb(7);
    const originalSelect = detailDb.select.getMockImplementation()!;
    detailDb.select.mockImplementation(() => ({
      from: vi.fn((table: unknown) => {
        if (table === repositories) {
          return { innerJoin: () => ({ where: () => ({ limit: async () => [{ repository: row, note: null, priority: 42 }] }) }) };
        }
        if (table === repoChunks) return { where: () => ({ groupBy: async () => [] }) };
        return originalSelect().from(table);
      }),
    }));
    await expect(createCaller(detailDb).getRepository({ id: 1 })).resolves.toMatchObject({ ...signals, priority: 42 });
  });

  const dialect = new PgDialect();
  const whereSqlIncludesPositiveCondition = (db: any) =>
    db._capturedWhere
      .flat()
      .some((arg: unknown) =>
        dialect.sqlToQuery(arg as never).sql.includes('"github_repository_id" is not null'));

  it("getRepositories 的查询条件包含正向条件（githubRepositoryId IS NOT NULL）", async () => {
    const db = createCaptureDb();
    await createCaller(db).getRepositories();
    expect(whereSqlIncludesPositiveCondition(db)).toBe(true);
  });

  it("getRepositoryCount 按当前租户统计未归档的真实 GitHub 仓库", async () => {
    const db = createCaptureDb({ repoRows: [{ count: 137 }] });
    const caller = appRouter.createCaller({
      db,
      req: {} as any,
      res: {} as any,
      authMode: "invite-beta",
      principal: { kind: "user", authMethod: "pat", userId: 42, role: "member", name: null, patId: 1, patScope: "read" },
    });

    await expect(caller.getRepositoryCount()).resolves.toEqual({ count: 137 });

    const join = dialect.sqlToQuery(db._capturedJoins[0]);
    expect(join.sql).toContain('"user_watched_repositories"."repo_id" = "repositories"."id"');
    expect(join.sql).toContain('"user_watched_repositories"."user_id" = $1');
    expect(join.params).toEqual([42]);

    const where = dialect.sqlToQuery(db._capturedWhere.flat().at(-1));
    expect(where.sql).toContain('"github_repository_id" is not null');
    expect(where.sql).toContain('"user_watched_repositories"."is_archived" = $1');
    expect(where.params).toEqual([false]);
  });

  it("getRepositoryCount 在查询无结果时返回 0", async () => {
    const db = createCaptureDb({ repoRows: [] });
    await expect(createCaller(db).getRepositoryCount()).resolves.toEqual({ count: 0 });
  });

  it("getRepositories binds escaped keyword and policy path patterns as literal text", async () => {
    const db = createCaptureDb();
    await createCaller(db).getRepositories({
      search: "50%_\\Signal", hasAiPolicyFile: "AI_POLICY.md", maxOpenPrs: 0, minExternalPrRatio: 0,
    });
    const query = dialect.sqlToQuery(db._capturedWhere.flat().at(-1));
    expect(query.sql).toContain("jsonb_array_elements_text");
    expect(query.sql).toContain('"open_pr_count" is not null');
    expect(query.params).toEqual([
      false, "%50\\%\\_\\\\Signal%", "%50\\%\\_\\\\Signal%", "%50\\%\\_\\\\Signal%",
      0, 0, "AI_POLICY.md", "%/AI\\_POLICY.md", "\\",
    ]);
  });

  it.each(["asc", "desc"] as const)("getRepositories builds case-insensitive name ordering (%s)", async (sortOrder) => {
    const db = createCaptureDb();
    await expect(createCaller(db).getRepositories({ sortBy: "name", sortOrder })).resolves.toEqual([]);
    expect(db._capturedOrderBy.at(-1).map((expression: SQL) => dialect.sqlToQuery(expression).sql)).toEqual([
      `LOWER("repositories"."full_name") ${sortOrder} NULLS LAST`,
      '"repositories"."id" desc',
    ]);
  });

  it("requireWatchedRepositoryByFullName：reference fullName 即使带伪 watch 也被正向条件排除", async () => {
    const db = createCaptureDb({ watched: [] });
    await expect(
      createCaller(db).startHealthAnalysis({ repoFullName: "tech-stack/react" }),
    ).rejects.toThrow(/not found/);
    expect(whereSqlIncludesPositiveCondition(db)).toBe(true);
  });

  it("syncEmbeddingStatus 的 whereClause 包含正向条件", async () => {
    const db = createCaptureDb();
    await createCaller(db).syncEmbeddingStatus({});
    expect(whereSqlIncludesPositiveCondition(db)).toBe(true);
  });
});
