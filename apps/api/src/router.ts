/**
 * @package @devscope/api
 * @description tRPC 路由定义
 *
 * 定义所有 API 路由和处理逻辑。
 *
 * @module router
 */

import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure, authenticatedProcedure } from "./trpc";
import {
  enforceBetaQuota,
  requireWatchedRepositoryByFullName,
  resolveOptionalRequestUserId,
  resolveRequestUserId,
  resolveUserGitHubTokenForRequest,
  type Context,
} from "./context";
import { rethrowDomainError } from "./domain-error";
import { createAI, BGEEmbeddingProvider } from "@devscope/ai";
import {
  semanticSearchRepoChunks,
  getRepositoryByFullName,
  createPipeline,
  parseRepoFullName,
  repositories,
  repositoryGroups,
  groupMembers,
  listDescendantGroupIds,
  repoChunks,
  createGitHubCollector,
  PrivateRepositoryNotAllowedError,
  type GitHubFollowingRepo,
  getReleasesByRepoId,
  hasConflictingWorkflowJob,
  listWorkflowReportsByRepository,
  workflowExecutions,
  workflowReports,
  enqueueRestartableJob,
  HEALTH_ANALYSIS_JOB,
  healthAnalysisJobKey,
  healthAnalysisJobPayloadSchema,
  reconcileRepositoryEmbeddingStatus,
  userWatchedRepositories,
  type Db,
  isRealGitHubRepository,
  getRepositoryDeleteImpact,
  setRepositoryArchived,
  deleteRepositoryForUser,
} from "@devscope/db";
import { asc, desc, eq, sql, and, or, exists, ilike, inArray, isNotNull, lte } from "drizzle-orm";
import {
  repositoryAnalysisRequestSchema,
  repositoryAnalysisSchema,
  semanticSearchRequestSchema,
  semanticSearchResponseSchema,
  repositoryDetailSchema,
  repositoryListInputSchema,
  repositoryReleaseSchema,
  getRepositoryReleasesInputSchema,
  updateRepoPriorityInputSchema,
  updateRepoPriorityResultSchema,
  type RepositoryAnalysis,
} from "@devscope/shared";
import { groupsRouter, groupMembersRouter, groupsQueryRouter } from "./router/groups";
import { graphRouter } from "./router/graph";
import { discoveryRouter } from "./router/discovery";
import { externalResourcesRouter, externalResourceGroupsRouter } from "./router/external-resources";
import { v4 as uuidv4 } from "uuid";
import { adminRouter, inviteRouter } from "./router/admin";
import { personalAccessTokenRouter } from "./router/pat";

const watchedRepositoryPriority = sql<number>`COALESCE(${userWatchedRepositories.priority}, 0)`;
const externalPrRatio = sql`CASE WHEN ${repositories.recentMergedPrCount} > 0
  THEN ${repositories.recentExternalMergedPrCount}::double precision / ${repositories.recentMergedPrCount}::double precision
  ELSE NULL END`;

const repositoryListSortExpressions = {
  stars: repositories.stars,
  name: sql`LOWER(${repositories.fullName})`,
  forks: repositories.forks,
  priority: watchedRepositoryPriority,
  lastFetchedAt: repositories.lastFetchedAt,
  starredAt: userWatchedRepositories.starredAt,
  openPrCount: repositories.openPrCount,
  externalPrRatio,
  latestMergedPrAt: repositories.latestMergedPrAt,
};

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => "\\" + character);
}

const activeRepositoryCollections = new Set<string>();

interface RepositoryIdentityMatch {
  id: number;
  githubRepositoryId: string | null;
  fullName: string;
}

export function resolveFollowingRepositoryMatch(
  matches: RepositoryIdentityMatch[],
  incoming: { githubRepositoryId: string; fullName: string },
): RepositoryIdentityMatch | null {
  const idMatch = matches.find(
    (row) => row.githubRepositoryId === incoming.githubRepositoryId,
  );
  const nameMatch = matches.find((row) => row.fullName === incoming.fullName);

  if (idMatch && nameMatch && idMatch.id !== nameMatch.id) {
    throw new Error(
      `Repository identity conflict: ${incoming.githubRepositoryId} and ${incoming.fullName} match different rows`,
    );
  }
  if (
    nameMatch?.githubRepositoryId
    && nameMatch.githubRepositoryId !== incoming.githubRepositoryId
  ) {
    throw new Error(
      `Repository identity conflict: ${incoming.fullName} belongs to ${nameMatch.githubRepositoryId}`,
    );
  }
  return idMatch ?? nameMatch ?? null;
}

function normalizeRepoKey(fullName: string): string {
  const { owner, repo } = parseRepoFullName(fullName.trim());
  return `${owner}/${repo}`.toLowerCase();
}

async function requireWatchedRepository(
  db: Db,
  userId: number,
  repoId: number,
): Promise<void> {
  const [association] = await db
    .select({ repoId: userWatchedRepositories.repoId })
    .from(userWatchedRepositories)
    .where(and(
      eq(userWatchedRepositories.userId, userId),
      eq(userWatchedRepositories.repoId, repoId),
      eq(userWatchedRepositories.isArchived, false),
    ))
    .limit(1);

  if (!association) {
    throw new TRPCError({ code: "NOT_FOUND", message: `Repository with ID ${repoId} not found` });
  }
}

const onlyPublicRepositoriesMessage = "Only public repositories are supported";

function rethrowGitHubRepositoryError(error: unknown): never {
  if (error instanceof PrivateRepositoryNotAllowedError) {
    throw new TRPCError({ code: "FORBIDDEN", message: onlyPublicRepositoriesMessage });
  }
  throw error;
}

async function fetchPublicFollowing(ctx: Context, token: string | undefined, limit: number) {
  const createCollector = ctx.externalServices?.createGitHubCollector ?? createGitHubCollector;
  const following = await createCollector(token, { allowEnvFallback: false })
    .getFollowing(undefined, limit, { publicOnly: true });
  return following.filter((repo) => repo.isPrivate === false);
}

async function syncWatchedFollowing(
  db: Pick<Db, "select" | "insert">,
  userId: number,
  following: GitHubFollowingRepo[],
  now = new Date(),
): Promise<number> {
  let synced = 0;
  for (const repo of following) {
    if (!repo.starredAt) continue;
    const storedRepos = await db.select({
      id: repositories.id,
      githubRepositoryId: repositories.githubRepositoryId,
      fullName: repositories.fullName,
    }).from(repositories).where(or(
      eq(repositories.githubRepositoryId, repo.githubRepositoryId),
      eq(repositories.fullName, repo.fullName),
    ));
    const storedRepo = resolveFollowingRepositoryMatch(storedRepos, repo);
    if (!storedRepo) continue;
    await db.insert(userWatchedRepositories).values({
      userId,
      repoId: storedRepo.id,
      repoFullName: repo.fullName,
      starredAt: repo.starredAt,
    }).onConflictDoUpdate({
      target: [userWatchedRepositories.userId, userWatchedRepositories.repoId],
      set: { starredAt: repo.starredAt, repoFullName: repo.fullName, isArchived: false, updatedAt: now },
    });
    synced++;
  }
  return synced;
}

// ============================================================================
// 初始化 AI 服务
// ============================================================================

/**
 * 创建 AI 提供者实例
 * 注意：延迟创建以确保环境变量已加载
 */
function getAI() {
  return createAI();
}

// ============================================================================
// 应用路由器
// ============================================================================

/**
 * 应用路由器
 * @description 包含所有 tRPC 路由
 */
export const appRouter = router({
  invite: inviteRouter,
  admin: adminRouter,
  personalAccessToken: personalAccessTokenRouter,

  // 仓库分组相关路由
  groups: groupsRouter,
  groupMembers: groupMembersRouter,
  groupsQuery: groupsQueryRouter,

  // 仓库关系图谱
  graph: graphRouter,

  // GitHub Trending 与 DevScope 发现榜
  discovery: discoveryRouter,

  // 外部资源（文章、论文、网站）独立收藏与分组
  externalResources: externalResourcesRouter,
  externalResourceGroups: externalResourceGroupsRouter,

  /**
   * 获取用户关注的仓库列表
   * @description 从 GitHub API 获取认证用户关注的仓库列表
   */
  getFollowing: authenticatedProcedure
    .input(z.object({
      limit: z.number().min(1).max(100).default(30),
    }).optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 30;
      if (ctx.authMode === "invite-beta") {
        const userId = await resolveRequestUserId(ctx);
        const token = await resolveUserGitHubTokenForRequest(ctx, userId);
        await enforceBetaQuota(ctx, "github_io", "getFollowing");
        return fetchPublicFollowing(ctx, token, limit);
      }

      const github = createGitHubCollector();
      const repos = await github.getFollowing(undefined, limit);
      const userId = await resolveRequestUserId(ctx);
      try {
        await syncWatchedFollowing(ctx.db, userId, repos);
      } catch (error) {
        console.warn("[getFollowing] Failed to update starredAt:", error);
      }
      return repos;
    }),

  syncFollowing: authenticatedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).default(30) }).default({}))
    .output(z.object({ synced: z.number().int().nonnegative(), total: z.number().int().nonnegative() }))
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const token = await resolveUserGitHubTokenForRequest(ctx, userId);
      await enforceBetaQuota(ctx, "github_io", "syncFollowing");
      const following = ctx.authMode === "invite-beta"
        ? await fetchPublicFollowing(ctx, token, input.limit)
        : await createGitHubCollector().getFollowing(undefined, input.limit);
      const synced = await ctx.db.transaction((tx) => syncWatchedFollowing(tx, userId, following, ctx.now?.()));
      return { synced, total: following.length };
    }),

  /**
   * 获取仓库详细统计数据
   * @description 获取代码活跃度、Issues、PRs、贡献者和社区文件统计
   */
  getRepositoryStats: authenticatedProcedure
    .input(z.object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Invalid repository format. Expected: owner/repo"),
    }))
    .query(async ({ ctx, input }) => {
      const [owner, name] = input.repo.split("/");
      const beta = ctx.authMode === "invite-beta";
      const createCollector = ctx.externalServices?.createGitHubCollector ?? createGitHubCollector;
      const token = beta
        ? await resolveUserGitHubTokenForRequest(ctx, await resolveRequestUserId(ctx))
        : undefined;
      await enforceBetaQuota(ctx, "github_io", "getRepositoryStats");
      const stats = beta
        ? await createCollector(token, { allowEnvFallback: false }).getRepositoryStats(owner, name, { publicOnly: true })
          .catch(rethrowGitHubRepositoryError)
        : await createCollector().getRepositoryStats(owner, name);

      return {
        repository: {
          ...stats.repository,
          createdAt: stats.repository.createdAt.toISOString(),
          updatedAt: stats.repository.updatedAt.toISOString(),
          pushedAt: stats.repository.pushedAt.toISOString(),
        },
        commitFrequency: {
          ...stats.commitFrequency,
          lastCommitDate: stats.commitFrequency.lastCommitDate.toISOString(),
        },
        issuesStats: stats.issuesStats,
        prStats: stats.prStats,
        contributorsStats: stats.contributorsStats,
        communityFiles: stats.communityFiles,
      };
    }),

  /** 读取仓库删除影响，实际删除前必须由调用方明确确认。 */
  getRepositoryDeleteImpact: authenticatedProcedure
    .input(z.object({ repoId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      return getRepositoryDeleteImpact(ctx.db, userId, input.repoId).catch(rethrowDomainError);
    }),

  archiveRepository: authenticatedProcedure
    .input(z.object({ repoId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      return setRepositoryArchived(ctx.db, userId, input.repoId, true).catch(rethrowDomainError);
    }),

  unarchiveRepository: authenticatedProcedure
    .input(z.object({ repoId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      return setRepositoryArchived(ctx.db, userId, input.repoId, false).catch(rethrowDomainError);
    }),

  deleteRepository: authenticatedProcedure
    .input(z.object({ repoId: z.number().int().positive(), confirm: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      return deleteRepositoryForUser(ctx.db, userId, input.repoId).catch(rethrowDomainError);
    }),

  /**
   * 获取仓库列表
   * @description 获取已采集的仓库列表
   */
  getRepositories: authenticatedProcedure
    .input(repositoryListInputSchema.default({}))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      const filters = [isRealGitHubRepository, eq(userWatchedRepositories.isArchived, false)];

      if (input.groupId !== undefined) {
        let groupIds: number[] | null;
        if (input.includeSubgroups) {
          groupIds = await listDescendantGroupIds(db, userId, input.groupId);
        } else {
          const [group] = await db
            .select({ id: repositoryGroups.id })
            .from(repositoryGroups)
            .where(and(eq(repositoryGroups.id, input.groupId), eq(repositoryGroups.userId, userId)))
            .limit(1);
          groupIds = group ? [group.id] : null;
        }
        if (!groupIds) {
          throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在或无权访问" });
        }
        filters.push(exists(
          db.select({ repoId: groupMembers.repoId })
            .from(groupMembers)
            .where(and(
              eq(groupMembers.repoId, repositories.id),
              inArray(groupMembers.groupId, groupIds),
            )),
        ));
      }
      if (input.search !== undefined) {
        const pattern = "%" + escapeLike(input.search) + "%";
        filters.push(or(
          ilike(repositories.fullName, pattern),
          ilike(repositories.description, pattern),
          ilike(userWatchedRepositories.notes, pattern),
        )!);
      }
      if (input.language !== undefined) {
        filters.push(sql`LOWER(${repositories.language}) = LOWER(${input.language})`);
      }
      if (input.licenseStatus !== undefined) {
        filters.push(eq(repositories.licenseStatus, input.licenseStatus));
      }
      if (input.minPriority !== undefined) {
        filters.push(sql`${watchedRepositoryPriority} >= ${input.minPriority}`);
      }
      if (input.maxOpenPrs !== undefined) {
        filters.push(isNotNull(repositories.openPrCount), lte(repositories.openPrCount, input.maxOpenPrs));
      }
      if (input.minExternalPrRatio !== undefined) {
        filters.push(sql`${externalPrRatio} >= ${input.minExternalPrRatio}`);
      }
      if (input.hasAiPolicyFile !== undefined) {
        const target = input.hasAiPolicyFile;
        const suffixPattern = "%/" + escapeLike(target);
        filters.push(isNotNull(repositories.aiPolicyFiles), sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${repositories.aiPolicyFiles}) AS f(path)
          WHERE LOWER(f.path) = LOWER(${target}) OR LOWER(f.path) LIKE LOWER(${suffixPattern}) ESCAPE ${"\\"}
        )`);
      }
      const sortExpression = repositoryListSortExpressions[input.sortBy];
      const sort = input.sortOrder === "asc" ? asc(sortExpression) : desc(sortExpression);

      const repos = await db
        .select({
          id: repositories.id,
          fullName: repositories.fullName,
          name: repositories.name,
          owner: repositories.owner,
          description: repositories.description,
          url: repositories.url,
          stars: repositories.stars,
          forks: repositories.forks,
          priority: userWatchedRepositories.priority,
          openIssues: repositories.openIssues,
          openIssueCount: repositories.openIssueCount,
          openPrCount: repositories.openPrCount,
          recentMergedPrCount: repositories.recentMergedPrCount,
          recentExternalMergedPrCount: repositories.recentExternalMergedPrCount,
          latestMergedPrAt: repositories.latestMergedPrAt,
          aiPolicyFiles: repositories.aiPolicyFiles,
          aiPolicyExcerpts: repositories.aiPolicyExcerpts,
          contributionSignalsFetchedAt: repositories.contributionSignalsFetchedAt,
          language: repositories.language,
          license: repositories.license,
          licenseStatus: repositories.licenseStatus,
          lastFetchedAt: repositories.lastFetchedAt,
          starredAt: userWatchedRepositories.starredAt,
          note: userWatchedRepositories.notes,
        })
        .from(repositories)
        .innerJoin(
          userWatchedRepositories,
          and(
            eq(userWatchedRepositories.repoId, repositories.id),
            eq(userWatchedRepositories.userId, userId),
          ),
        )
        .where(and(...filters))
        .orderBy(sql`${sort} NULLS LAST`, desc(repositories.id))
        .limit(input.limit)
        .offset(input.offset);

      return repos.map((repo) => ({
        ...repo,
        priority: repo.priority ?? 0,
        latestMergedPrAt: repo.latestMergedPrAt?.toISOString() ?? null,
        contributionSignalsFetchedAt: repo.contributionSignalsFetchedAt?.toISOString() ?? null,
        lastFetchedAt: repo.lastFetchedAt?.toISOString(),
        starredAt: repo.starredAt?.toISOString() ?? null,
      }));
    }),

  getRepositoryCount: authenticatedProcedure
    .output(z.object({ count: z.number().int().nonnegative() }))
    .query(async ({ ctx }) => {
      const userId = await resolveRequestUserId(ctx);
      const [row] = await ctx.db
        .select({ count: sql<number>`count(distinct ${repositories.id})::integer` })
        .from(repositories)
        .innerJoin(
          userWatchedRepositories,
          and(
            eq(userWatchedRepositories.repoId, repositories.id),
            eq(userWatchedRepositories.userId, userId),
          ),
        )
        .where(and(isRealGitHubRepository, eq(userWatchedRepositories.isArchived, false)));

      return { count: Number(row?.count ?? 0) };
    }),

  /**
   * 获取仓库详情
   * @description 根据 ID 获取单个仓库的详细信息
   */
  getRepository: authenticatedProcedure
    .input(z.object({
      id: z.number(),
    }))
    .output(repositoryDetailSchema)
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      const repoList = await db
        .select({
          repository: repositories,
          note: userWatchedRepositories.notes,
          priority: userWatchedRepositories.priority,
        })
        .from(repositories)
        .innerJoin(
          userWatchedRepositories,
          and(
            eq(userWatchedRepositories.repoId, repositories.id),
            eq(userWatchedRepositories.userId, userId),
          ),
        )
        .where(and(eq(repositories.id, input.id), isRealGitHubRepository, eq(userWatchedRepositories.isArchived, false)))
        .limit(1);

      if (repoList.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Repository with ID ${input.id} not found` });
      }

      const { repository: repo, note, priority } = repoList[0];

      // 分块统计 - SQL 聚合，不加载向量数据
      const chunkStatsRows = await db
        .select({
          chunkType: repoChunks.chunkType,
          count: sql<number>`count(*)`,
        })
        .from(repoChunks)
        .where(eq(repoChunks.repoId, input.id))
        .groupBy(repoChunks.chunkType);

      const chunkStats = {
        total: chunkStatsRows.reduce((sum, r) => sum + Number(r.count), 0),
        readme: Number(chunkStatsRows.find((r) => r.chunkType === "readme")?.count ?? 0),
        issues: Number(chunkStatsRows.find((r) => r.chunkType === "issues")?.count ?? 0),
        commits: Number(chunkStatsRows.find((r) => r.chunkType === "commits")?.count ?? 0),
      };

      return {
        id: repo.id,
        fullName: repo.fullName,
        name: repo.name,
        owner: repo.owner,
        description: repo.description,
        note,
        priority: priority ?? 0,
        url: repo.url,
        stars: repo.stars,
        forks: repo.forks,
        openIssues: repo.openIssues,
        openIssueCount: repo.openIssueCount,
        openPrCount: repo.openPrCount,
        recentMergedPrCount: repo.recentMergedPrCount,
        recentExternalMergedPrCount: repo.recentExternalMergedPrCount,
        latestMergedPrAt: repo.latestMergedPrAt?.toISOString() ?? null,
        aiPolicyFiles: repo.aiPolicyFiles,
        aiPolicyExcerpts: repo.aiPolicyExcerpts,
        contributionSignalsFetchedAt: repo.contributionSignalsFetchedAt?.toISOString() ?? null,
        language: repo.language,
        license: repo.license,
        licenseStatus: repo.licenseStatus,
        readme: repo.readme,
        readmeUrl: repo.readmeUrl,
        lastFetchedAt: repo.lastFetchedAt?.toISOString(),
        createdAt: repo.createdAt.toISOString(),
        chunkStats,
      };
    }),

  /**
   * 获取仓库健康分析报告历史
   * @description 按当前用户和仓库隔离，最新报告优先
   */
  getRepositoryHealthReports: authenticatedProcedure
    .input(z.object({
      repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
    }))
    .output(z.array(z.object({
      reportId: z.string(),
      executionId: z.string(),
      summary: z.string().nullable(),
      createdAt: z.string(),
    })))
    .query(async ({ ctx, input }) => {
      const userId = await resolveOptionalRequestUserId(ctx);
      if (userId === null) {
        return [];
      }
      const reports = await listWorkflowReportsByRepository(
        ctx.db,
        input.repoFullName,
        userId
      );

      return reports.map((report) => ({
        ...report,
        createdAt: report.createdAt.toISOString(),
      }));
    }),

  /**
   * 获取仓库 Releases
   * @description 根据 ID 获取仓库的 Release 版本列表
   */
  getReleases: authenticatedProcedure
    .input(getRepositoryReleasesInputSchema)
    .output(z.array(repositoryReleaseSchema))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await requireWatchedRepository(db, userId, input.repoId);
      const releases = await getReleasesByRepoId(db, input.repoId, input.limit);

      return releases.map((r) => ({
        id: r.id.toString(),
        tagName: r.tagName,
        name: r.name,
        body: r.body,
        author: r.author,
        createdAt: r.createdAt.toISOString(),
        publishedAt: r.publishedAt?.toISOString() || null,
        htmlUrl: r.htmlUrl,
        zipUrl: r.zipUrl,
        tarUrl: r.tarUrl,
        assets: r.assets,
        isPrerelease: r.isPrerelease,
      }));
    }),

  /**
   * 采集仓库数据
   * @description 触发数据采集流程，拉取 GitHub 数据并存储到数据库
   */
  collectRepository: authenticatedProcedure
    .input(z.object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
      skipEmbeddings: z.boolean().optional(), // 是否跳过向量化（快速采集模式）
    }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      const beta = ctx.authMode === "invite-beta";
      const token = await resolveUserGitHubTokenForRequest(ctx, userId);
      await enforceBetaQuota(ctx, "github_io", "collectRepository");

      const repoKey = normalizeRepoKey(input.repo);
      if (activeRepositoryCollections.has(repoKey)) {
        throw new TRPCError({ code: "CONFLICT", message: "该仓库正在采集或向量化中，请稍后再试" });
      }

      activeRepositoryCollections.add(repoKey);

      let backgroundTaskOwnsLock = false;

      console.log("[collectRepository] Starting collection for:", input.repo, "skipEmbeddings:", input.skipEmbeddings);

      try {
        const makePipeline = ctx.externalServices?.createPipeline ?? createPipeline;
        const pipeline = beta
          ? makePipeline(db, { githubToken: token, allowEnvFallback: false, publicOnly: true })
          : makePipeline(db);
        // 始终执行快速采集
        const result = await pipeline.run({
          repo: input.repo,
          config: { skipEmbeddings: true }, // 始终先快速采集
        });
        console.log("[collectRepository] Quick collection result:", result);

        if (result.status !== "completed" || !result.repository || !result.collectionVersion) {
          if (result.errorCode === "PRIVATE_REPOSITORY_NOT_ALLOWED") {
            throw new TRPCError({ code: "FORBIDDEN", message: onlyPublicRepositoriesMessage });
          }
          if (result.errorCode === "GITHUB_CREDENTIAL_REQUIRED") {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: "GitHub credential required" });
          }
          throw new Error(result.error || "仓库采集未提交有效快照");
        }

        await db
          .insert(userWatchedRepositories)
          .values({
            userId,
            repoId: result.repository.id,
            repoFullName: result.repository.fullName,
          })
          .onConflictDoUpdate({
            target: [userWatchedRepositories.userId, userWatchedRepositories.repoId],
            set: { repoFullName: result.repository.fullName, isArchived: false, updatedAt: new Date() },
          });

        // 如果用户没有选择跳过向量化，启动后台向量化任务
        if (!input.skipEmbeddings && result.chunksCollected > 0) {
          console.log("[collectRepository] Starting background embedding for repo:", result.repository.id);
          pipeline.runEmbeddingsInBackground(result.repository.id, result.collectionVersion).then((outcome) => {
            console.log("[collectRepository] Background embedding outcome:", outcome);
          }).catch((err) => {
            console.error("[collectRepository] Background embedding failed:", err);
          }).finally(() => {
            activeRepositoryCollections.delete(repoKey);
          });
          backgroundTaskOwnsLock = true;
          result.embeddingInBackground = true;
        }

        const { collectionVersion: _collectionVersion, ...publicResult } = result;
        return publicResult;
      } catch (err) {
        if (beta) rethrowGitHubRepositoryError(err);
        console.error("[collectRepository] Error:", err);
        throw err;
      } finally {
        if (!backgroundTaskOwnsLock) {
          activeRepositoryCollections.delete(repoKey);
        }
      }
    }),

  updateRepoPriority: authenticatedProcedure
    .input(updateRepoPriorityInputSchema)
    .output(updateRepoPriorityResultSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const [updated] = await ctx.db
        .update(userWatchedRepositories)
        .set({ priority: input.priority, updatedAt: new Date() })
        .where(and(
          eq(userWatchedRepositories.userId, userId),
          eq(userWatchedRepositories.repoId, input.repoId),
          eq(userWatchedRepositories.isArchived, false),
        ))
        .returning({ repoId: userWatchedRepositories.repoId });
      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Repository with ID ${input.repoId} not found` });
      }
      return { success: true, repoId: updated.repoId, priority: input.priority };
    }),

  // 更新仓库备注
  updateRepoNote: authenticatedProcedure
    .input(z.object({
      repoId: z.number(),
      note: z.string(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      const [updated] = await db
        .update(userWatchedRepositories)
        .set({ notes: input.note || null, updatedAt: new Date() })
        .where(and(
          eq(userWatchedRepositories.userId, userId),
          eq(userWatchedRepositories.repoId, input.repoId),
          eq(userWatchedRepositories.isArchived, false),
        ))
        .returning({ repoId: userWatchedRepositories.repoId });
      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Repository with ID ${input.repoId} not found` });
      }
      return { success: true };
    }),

  /**
   * 启动可恢复的健康度分析
   * @description 在同一事务中创建持久任务和 execution，立即返回 executionId
   */
  startHealthAnalysis: authenticatedProcedure
    .input(z.object({
      repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "格式应为 owner/repo"),
    }))
    .output(z.object({
      executionId: z.string(),
      deduplicated: z.boolean(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await requireWatchedRepositoryByFullName(db, userId, input.repoFullName);
      if (ctx.authMode === "invite-beta") await resolveUserGitHubTokenForRequest(ctx, userId);
      await enforceBetaQuota(ctx, "job_enqueue", "startHealthAnalysis");

      const executionId = uuidv4();
      const idempotencyKey = healthAnalysisJobKey(input.repoFullName);

      return db.transaction(async (tx) => {
        const { job, enqueued } = await enqueueRestartableJob(tx, {
          userId,
          type: HEALTH_ANALYSIS_JOB,
          idempotencyKey,
          payload: { executionId, repoFullName: input.repoFullName },
          priority: 5,
          maxAttempts: 3,
        });

        if (!enqueued) {
          const existingPayload = healthAnalysisJobPayloadSchema.parse(job.payload);
          return { executionId: existingPayload.executionId, deduplicated: true };
        }

        await tx.insert(workflowExecutions).values({
          executionId,
          userId,
          workflowId: "agent_health_analysis",
          workflowType: "health_report",
          status: "pending",
          input: {
            repos: [input.repoFullName],
            analysisType: "health_report",
          },
          currentNode: "queued",
        });

        return { executionId, deduplicated: false };
      });
    }),

  /**
   * 查询分析执行状态
   */
  getAnalysisStatus: authenticatedProcedure
    .input(z.object({
      executionId: z.string().min(1),
    }))
    .output(z.object({
      executionId: z.string(),
      status: z.enum(["pending", "running", "completed", "failed", "cancelled"]),
      progressPercent: z.number().nullable(),
      currentNode: z.string().nullable(),
      error: z.string().nullable(),
      startedAt: z.string().nullable(),
      completedAt: z.string().nullable(),
    }))
    .query(async ({ ctx, input }) => {
      const userId = await resolveOptionalRequestUserId(ctx);
      if (userId === null) {
        throw new TRPCError({ code: "NOT_FOUND", message: "执行记录不存在" });
      }

      const [row] = await ctx.db
        .select({
          executionId: workflowExecutions.executionId,
          status: workflowExecutions.status,
          progressPercent: workflowExecutions.progressPercent,
          currentNode: workflowExecutions.currentNode,
          error: workflowExecutions.error,
          startedAt: workflowExecutions.startedAt,
          completedAt: workflowExecutions.completedAt,
        })
        .from(workflowExecutions)
        .where(
          and(
            eq(workflowExecutions.executionId, input.executionId),
            eq(workflowExecutions.userId, userId),
          )
        )
        .limit(1);

      if (!row || await hasConflictingWorkflowJob(ctx.db, input.executionId, userId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "执行记录不存在" });
      }

      return {
        executionId: row.executionId,
        status: row.status,
        progressPercent: row.progressPercent,
        currentNode: row.currentNode,
        error: row.error,
        startedAt: row.startedAt?.toISOString() ?? null,
        completedAt: row.completedAt?.toISOString() ?? null,
      };
    }),

  /**
   * 获取健康度报告
   */
  getHealthReport: authenticatedProcedure
    .input(z.object({
      executionId: z.string().min(1),
    }))
    .output(z.object({
      reportId: z.string(),
      reportType: z.string(),
      reportData: z.unknown(),
      summary: z.string().nullable(),
      createdAt: z.string(),
    }).nullable())
    .query(async ({ ctx, input }) => {
      const userId = await resolveOptionalRequestUserId(ctx);
      if (userId === null) {
        return null;
      }

      const [row] = await ctx.db
        .select({
          reportId: workflowReports.reportId,
          reportType: workflowReports.reportType,
          reportData: workflowReports.reportData,
          summary: workflowReports.summary,
          createdAt: workflowReports.createdAt,
        })
        .from(workflowReports)
        .innerJoin(workflowExecutions, and(
          eq(workflowExecutions.executionId, workflowReports.executionId),
          eq(workflowExecutions.userId, workflowReports.userId),
        ))
        .where(
          and(
            eq(workflowReports.executionId, input.executionId),
            eq(workflowReports.userId, userId),
          )
        )
        .limit(1);

      if (!row || await hasConflictingWorkflowJob(ctx.db, input.executionId, userId)) {
        return null;
      }

      return {
        reportId: row.reportId,
        reportType: row.reportType,
        reportData: row.reportData,
        summary: row.summary,
        createdAt: row.createdAt.toISOString(),
      };
    }),

  /**
   * 获取仓库向量化状态
   * @description 查询仓库的向量化进度和状态
   */
  getEmbeddingStatus: authenticatedProcedure
    .input(z.object({
      repoId: z.number(),
    }))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await requireWatchedRepository(db, userId, input.repoId);

      const repoList = await db
        .select({
          id: repositories.id,
          embeddingStatus: repositories.embeddingStatus,
          embeddingProgress: repositories.embeddingProgress,
          embeddingTotalChunks: repositories.embeddingTotalChunks,
          embeddingCompletedChunks: repositories.embeddingCompletedChunks,
          embeddingStartedAt: repositories.embeddingStartedAt,
          embeddingCompletedAt: repositories.embeddingCompletedAt,
          embeddingError: repositories.embeddingError,
        })
        .from(repositories)
        .where(eq(repositories.id, input.repoId))
        .limit(1);

      if (repoList.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Repository with ID ${input.repoId} not found` });
      }

      const repo = repoList[0];

      return {
        repoId: repo.id,
        status: repo.embeddingStatus || 'pending',
        progress: repo.embeddingProgress || 0,
        totalChunks: repo.embeddingTotalChunks || 0,
        completedChunks: repo.embeddingCompletedChunks || 0,
        startedAt: repo.embeddingStartedAt?.toISOString() || null,
        completedAt: repo.embeddingCompletedAt?.toISOString() || null,
        error: repo.embeddingError || null,
      };
    }),

  /**
   * 同步仓库向量化状态
   * @description 检查 repo_chunks 表中的 embedding 数据，更新 repositories 表的状态
   */
  syncEmbeddingStatus: authenticatedProcedure
    .input(z.object({
      repoId: z.number().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      if (input.repoId !== undefined) {
        await requireWatchedRepository(db, userId, input.repoId);
      }

      // 只同步当前用户关联的仓库；repositories 仍是可共享的 GitHub 实体。
      const whereClause = and(
        isRealGitHubRepository,
        input.repoId ? eq(repositories.id, input.repoId) : undefined,
      );

      const repoList = await db
        .select({
          id: repositories.id,
          fullName: repositories.fullName,
        })
        .from(repositories)
        .innerJoin(
          userWatchedRepositories,
          and(
            eq(userWatchedRepositories.repoId, repositories.id),
            eq(userWatchedRepositories.userId, userId),
            eq(userWatchedRepositories.isArchived, false),
          ),
        )
        .where(whereClause);

      const results = [];

      for (const repo of repoList) {
        const reconciled = await reconcileRepositoryEmbeddingStatus(db, repo.id);
        results.push({
          repoId: repo.id,
          fullName: repo.fullName,
          status: reconciled.status === "no_chunks"
            ? "no_chunks"
            : reconciled.changed
              ? `updated_to_${reconciled.status}`
              : "no_change",
          message: `${reconciled.status} (${reconciled.completedChunks}/${reconciled.totalChunks})`,
        });
      }

      return {
        total: repoList.length,
        results,
      };
    }),

  /**
   * 健康检查接口
   * @description 用于检查服务是否正常运行
   */
  health: publicProcedure.query(() => ({
    /** 服务状态 */
    status: "ok",
    /** 当前时间戳 */
    timestamp: new Date().toISOString(),
  })),

  /**
   * 问候接口
   * @description 接收名字并返回问候消息
   */
  greet: publicProcedure
    /** 输入验证：名字必须是非空字符串 */
    .input(z.object({ name: z.string() }))
    .query(({ input }) => ({
      /** 返回问候消息 */
      message: `Hello, ${input.name}!`,
    })),

  /**
   * 仓库健康度分析接口
   * @description 对 GitHub 仓库进行全面分析，返回结构化的健康度报告
   */
  analyzeRepository: authenticatedProcedure
    /** 输入验证：使用 shared 包中定义的请求 Schema */
    .input(repositoryAnalysisRequestSchema)
    /** 输出验证：使用 shared 包中定义的分析结果 Schema */
    .output(repositoryAnalysisSchema)
    .mutation(async ({ ctx, input }) => {
      const { owner, repo, context } = input;
      if (ctx.authMode === "invite-beta") {
        const userId = await resolveRequestUserId(ctx);
        await requireWatchedRepositoryByFullName(ctx.db, userId, `${owner}/${repo}`);
        await enforceBetaQuota(ctx, "ai_io", "analyzeRepository");
      }

      // 构建分析提示词
      const prompt = buildAnalysisPrompt(owner, repo, context);

      // 使用 AI 的结构化输出功能
      const ai = (ctx.externalServices?.getAI ?? getAI)();
      const result = await ai.structuredComplete<RepositoryAnalysis>(prompt, {
        schema: repositoryAnalysisSchema,
        toolName: "repository_analysis",
        toolDescription: "生成 GitHub 仓库健康度分析报告",
        system: `你是一个专业的开源项目分析师。你需要对给定的 GitHub 仓库进行全面评估，并返回结构化的分析结果。

评估维度：
1. 健康度评分（0-100）：综合考虑代码质量、文档完整性、社区活跃度等
2. 活动级别：high/medium/low/dead
3. 关键指标：Stars 增长率、Issue 解决率、贡献者多样性
4. 风险因素：识别项目面临的潜在风险
5. 机会因素：识别项目的发展机会
6. 推荐级别：invest/watch/avoid

请基于 GitHub 仓库 ${owner}/${repo} 的实际情况进行分析。`,
        temperature: 0.3, // 使用较低温度以获得更一致的结果
      });

      return result;
    }),

  /**
   * 语义搜索接口
   * @description 对已采集的仓库内容进行语义搜索，返回相关分块和 AI 生成的综合回答
   */
  semanticSearch: authenticatedProcedure
    /** 输入验证：使用 shared 包中定义的搜索请求 Schema */
    .input(semanticSearchRequestSchema)
    /** 输出验证：使用 shared 包中定义的搜索响应 Schema */
    .output(semanticSearchResponseSchema)
    .mutation(async ({ ctx, input }) => {
      const startTime = Date.now();
      const db = ctx.db;

      // 1. 解析仓库名称并验证格式
      const parts = input.repo.split("/");
      if (parts.length !== 2) {
        throw new Error(`Invalid repository format: ${input.repo}. Expected format: owner/repo`);
      }
      const [owner, repoName] = parts;
      const fullName = `${owner}/${repoName}`;

      const beta = ctx.authMode === "invite-beta";
      const watchedRepoId = beta
        ? await requireWatchedRepositoryByFullName(db, await resolveRequestUserId(ctx), fullName)
        : undefined;
      const repository = await getRepositoryByFullName(db, fullName);
      if (beta && repository?.id !== watchedRepoId) throw new TRPCError({ code: "NOT_FOUND" });
      if (!repository) {
        throw new Error(
          `Repository ${fullName} not found. Please collect the repository data first using the data collection pipeline.`
        );
      }
      if (!beta) {
        await requireWatchedRepository(db, await resolveRequestUserId(ctx), repository.id);
      }
      await enforceBetaQuota(ctx, "ai_io", "semanticSearch");

      // 3. 生成查询的 embedding 向量
      const embedder = ctx.externalServices?.createEmbedder?.() ?? new BGEEmbeddingProvider();
      const queryEmbedding = await embedder.embed(input.query);

      // 4. 使用 pgvector 进行语义搜索
      const chunks = await semanticSearchRepoChunks(
        db,
        repository.id,
        queryEmbedding,
        input.limit
      );

      // 5. 生成 AI 综合回答（可选）
      let answer: string | undefined;
      if (input.generateAnswer && chunks.length > 0) {
        // 构建上下文文本
        const contextText = chunks
          .map((c, i) => `[来源 ${i + 1}]: ${c.content}`)
          .join("\n\n");

        const prompt = `你是一个技术助手。基于以下从仓库 ${fullName} 中搜索到的相关内容，回答用户的问题。

用户问题："${input.query}"

搜索结果：
${contextText}

请提供一个简洁、准确的回答。如果搜索结果不足以回答问题，请明确说明。`;

        const ai = (ctx.externalServices?.getAI ?? getAI)();
        answer = await ai.complete(prompt, {
          maxTokens: 500,
          temperature: 0.5,
        });
      }

      const duration = Date.now() - startTime;

      // 6. 返回结果
      return {
        repository: {
          id: repository.id,
          fullName: repository.fullName,
          name: repository.name,
          owner: repository.owner,
          description: repository.description || undefined,
        },
        chunks: chunks.map((c) => ({
          id: c.id,
          content: c.content,
          chunkType: c.chunkType as any,
          sourceId: c.sourceId || undefined,
          chunkIndex: c.chunkIndex,
          tokenCount: c.tokenCount || undefined,
        })),
        answer,
        duration,
      };
    }),
});

/**
 * 构建仓库分析提示词
 * @description 根据输入参数构建详细的分析提示词
 *
 * @param owner - 仓库所有者
 * @param repo - 仓库名称
 * @param context - 额外的上下文信息
 * @returns 完整的分析提示词
 */
function buildAnalysisPrompt(owner: string, repo: string, context?: string): string {
  const repoInfo = `GitHub 仓库: ${owner}/${repo}`;

  if (context) {
    return `${repoInfo}\n\n额外上下文:\n${context}\n\n请基于以上信息，对这个仓库进行全面分析并返回结构化的健康度报告。`;
  }

  return `${repoInfo}\n\n请分析这个 GitHub 仓库的健康状况，并返回结构化的健康度报告。请重点关注以下方面：\n\n` +
    `1. 代码质量和架构\n` +
    `2. 文档完整性\n` +
    `3. 社区活跃度（stars、forks、contributors）\n` +
    `4. Issue 和 PR 处理情况\n` +
    `5. 最近提交频率\n` +
    `6. 潜在风险和发展机会`;
}

/**
 * 导出路由器类型
 * @description 用于前端类型推断
 */
export type AppRouter = typeof appRouter;
