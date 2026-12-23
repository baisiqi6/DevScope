/**
 * @package @devscope/api/router/groups
 * @description 仓库分组相关路由
 *
 * 处理仓库的分组管理、分组成员管理等功能。
 *
 * @module groups-router
 */

import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, authenticatedProcedure } from "../trpc";
import {
  repositoryGroups,
  groupMembers,
  repositories,
  userWatchedRepositories,
  type Db,
  isRealGitHubRepository,
  createRepositoryGroup,
  getAggregateRepositoryGroupView,
  getRepositoryGroupActivityDigest,
  listRepositoryGroupTree,
  moveRepositoryGroup,
  normalizeRepositoryGroupCount,
  reorderRepositoryGroupSiblings,
} from "@devscope/db";
import { resolveRequestUserId } from "../context";
import { rethrowDomainError } from "../domain-error";
import {
  createGroupSchema,
  updateGroupSchema,
  addGroupMemberSchema,
  batchAddGroupMembersSchema,
  moveGroupMemberSchema,
  reorderGroupMembersSchema,
  reorderGroupsSchema,
  aggregateGroupMembersInputSchema,
  groupActivityDigestInputSchema,
  groupActivityDigestSchema,
  moveGroupSchema,
  reorderGroupSiblingsSchema,
} from "@devscope/shared";
import { eq, and, desc, inArray, or, ilike, sql } from "drizzle-orm";

export { normalizeRepositoryGroupCount } from "@devscope/db";

const MAX_GROUP_BATCH_SIZE = 200;

function requireGroupBatchSize(size: number): void {
  if (size > MAX_GROUP_BATCH_SIZE) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "单次批量操作不能超过 200 项" });
  }
}

async function requireOwnedGroup(db: Pick<Db, "select">, userId: number, groupId: number): Promise<void> {
  const [group] = await db
    .select({ id: repositoryGroups.id })
    .from(repositoryGroups)
    .where(and(eq(repositoryGroups.id, groupId), eq(repositoryGroups.userId, userId)))
    .limit(1);

  if (!group) {
    throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在或无权访问" });
  }
}

async function requireOwnedRepositories(
  db: Pick<Db, "select">,
  userId: number,
  repoIds: number[],
): Promise<void> {
  const rows = await db
    .select({ repoId: userWatchedRepositories.repoId })
    .from(userWatchedRepositories)
    .where(and(
      eq(userWatchedRepositories.userId, userId),
      inArray(userWatchedRepositories.repoId, repoIds),
      eq(userWatchedRepositories.isArchived, false),
    ));

  if (rows.length !== repoIds.length) {
    throw new TRPCError({ code: "NOT_FOUND", message: "部分仓库不存在或无权访问" });
  }
}

// ============================================================================
// 分组路由
// ============================================================================

export const groupsRouter = router({
  /**
   * 获取所有分组
   */
  getAll: authenticatedProcedure
    .query(async ({ ctx }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      const tree = await listRepositoryGroupTree(db, userId);
      const flat: Array<Omit<(typeof tree)[number], "children">> = [];
      const visit = (nodes: typeof tree) => {
        for (const node of nodes) {
          const { children, ...group } = node;
          flat.push(group);
          visit(children);
        }
      };
      visit(tree);
      return flat;
    }),

  /** 获取当前用户的完整分组树。 */
  getTree: authenticatedProcedure.query(async ({ ctx }) => {
    const userId = await resolveRequestUserId(ctx);
    return listRepositoryGroupTree(ctx.db, userId);
  }),

  /** 获取当前分组及全部后代仓库的去重聚合视图。 */
  getAggregateWithMembers: authenticatedProcedure
    .input(aggregateGroupMembersInputSchema)
    .query(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const view = await getAggregateRepositoryGroupView(ctx.db, userId, input.groupId);
      if (!view) throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在或无权访问" });
      return {
        ...view,
        members: view.members.map(({ repository, ...member }) => ({
          ...member,
          repository: {
            ...repository,
            latestMergedPrAt: repository.latestMergedPrAt?.toISOString() ?? null,
            contributionSignalsFetchedAt: repository.contributionSignalsFetchedAt?.toISOString() ?? null,
          },
        })),
      };
    }),

  getActivityDigest: authenticatedProcedure
    .input(groupActivityDigestInputSchema)
    .output(groupActivityDigestSchema)
    .query(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      const digest = await getRepositoryGroupActivityDigest(ctx.db, userId, { ...input, now: ctx.now?.() });
      if (!digest) throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在或无权访问" });
      return digest;
    }),

  /**
   * 获取分组及其成员
   */
  getWithMembers: authenticatedProcedure
    .input(z.object({ groupId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      // 获取分组信息
      const [group] = await db
        .select()
        .from(repositoryGroups)
        .where(
          and(
            eq(repositoryGroups.id, input.groupId),
            eq(repositoryGroups.userId, userId)
          )
        );

      if (!group) {
        throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在" });
      }

      // 获取分组成员
      const members = await db
        .select({
          id: groupMembers.id,
          groupId: groupMembers.groupId,
          repoId: groupMembers.repoId,
          orderIndex: groupMembers.orderIndex,
          createdAt: groupMembers.createdAt,
        })
        .from(groupMembers)
        .where(eq(groupMembers.groupId, input.groupId))
        .orderBy(groupMembers.orderIndex);

      // 获取仓库信息
      const repoIds = members.map((m) => m.repoId);
      const repos =
        repoIds.length > 0
          ? await db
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
                  eq(userWatchedRepositories.isArchived, false),
                ),
              )
              .where(inArray(repositories.id, repoIds))
          : [];

      const reposById = new Map(repos.map((repo) => [repo.id, repo]));

      // 组合数据
      const activeMembers = members.filter((member) => reposById.has(member.repoId));
      const membersWithRepos = activeMembers.map((member) => ({
        ...member,
        repository: reposById.has(member.repoId)
          ? (() => {
              const repo = reposById.get(member.repoId)!;
              return {
                ...repo,
                priority: repo.priority ?? 0,
                lastFetchedAt: repo.lastFetchedAt?.toISOString() ?? null,
                latestMergedPrAt: repo.latestMergedPrAt?.toISOString() ?? null,
                contributionSignalsFetchedAt: repo.contributionSignalsFetchedAt?.toISOString() ?? null,
                starredAt: repo.starredAt?.toISOString() ?? null,
              };
            })()
          : null,
      }));

      return {
        ...group,
        members: membersWithRepos,
        repoCount: new Set(activeMembers.map((member) => member.repoId)).size,
      };
    }),

  /**
   * 创建分组
   */
  create: authenticatedProcedure
    .input(createGroupSchema)
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      const group = await createRepositoryGroup(db, { userId, ...input }).catch(rethrowDomainError);

      return {
        ...group,
        repoCount: 0,
        directRepoCount: 0,
        aggregateRepoCount: 0,
      };
    }),

  /** 移动分组到另一个父级；null 表示移动到根级。 */
  move: authenticatedProcedure
    .input(moveGroupSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = await resolveRequestUserId(ctx);
      return moveRepositoryGroup(ctx.db, userId, input.groupId, input.parentId).catch(rethrowDomainError);
    }),

  /**
   * 更新分组
   */
  update: authenticatedProcedure
    .input(updateGroupSchema)
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      // 验证分组属于当前用户
      const [existing] = await db
        .select()
        .from(repositoryGroups)
        .where(
          and(
            eq(repositoryGroups.id, input.groupId),
            eq(repositoryGroups.userId, userId)
          )
        );

      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在" });
      }

      // 构建更新数据
      const updateData: Record<string, any> = {
        updatedAt: new Date(),
      };

      if (input.name !== undefined) updateData.name = input.name;
      if (input.color !== undefined) updateData.color = input.color;
      if (input.icon !== undefined) updateData.icon = input.icon;
      if (input.description !== undefined) updateData.description = input.description;

      const [group] = await db
        .update(repositoryGroups)
        .set(updateData)
        .where(and(eq(repositoryGroups.id, input.groupId), eq(repositoryGroups.userId, userId)))
        .returning();

      if (!group) throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在" });
      return group;
    }),

  /**
   * 删除分组（级联删除成员）
   */
  delete: authenticatedProcedure
    .input(z.object({ groupId: z.number().int().positive(), confirm: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      // 验证分组属于当前用户
      const [existing] = await db
        .select()
        .from(repositoryGroups)
        .where(
          and(
            eq(repositoryGroups.id, input.groupId),
            eq(repositoryGroups.userId, userId)
          )
        );

      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "分组不存在" });
      }

      const [child] = await db
        .select({ id: repositoryGroups.id })
        .from(repositoryGroups)
        .where(and(
          eq(repositoryGroups.parentId, input.groupId),
          eq(repositoryGroups.userId, userId),
        ))
        .limit(1);
      if (child) {
        throw new TRPCError({ code: "CONFLICT", message: "分组包含子分组，不能删除" });
      }

      await db
        .delete(repositoryGroups)
        .where(and(eq(repositoryGroups.id, input.groupId), eq(repositoryGroups.userId, userId)));

      return { success: true };
    }),

  /**
   * 重新排序分组
   */
  reorder: authenticatedProcedure
    .input(reorderGroupsSchema)
    .mutation(async ({ ctx, input }) => {
      requireGroupBatchSize(input.groupIds.length);
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      await reorderRepositoryGroupSiblings(db, userId, null, input.groupIds).catch(rethrowDomainError);
      return { success: true };
    }),

  /** 按完整兄弟集合重新排序。 */
  reorderSiblings: authenticatedProcedure
    .input(reorderGroupSiblingsSchema)
    .mutation(async ({ ctx, input }) => {
      requireGroupBatchSize(input.groupIds.length);
      const userId = await resolveRequestUserId(ctx);
      await reorderRepositoryGroupSiblings(
        ctx.db,
        userId,
        input.parentId,
        input.groupIds,
      ).catch(rethrowDomainError);
      return { success: true };
    }),
});

export const groupMembersRouter = router({
  /**
   * 添加仓库到分组
   */
  add: authenticatedProcedure
    .input(addGroupMemberSchema)
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await requireOwnedGroup(db, userId, input.groupId);
      await requireOwnedRepositories(db, userId, [input.repoId]);

      // 获取最大 orderIndex
      const [maxOrder] = await db
        .select({ max: sql<number>`MAX(${groupMembers.orderIndex})` })
        .from(groupMembers)
        .where(eq(groupMembers.groupId, input.groupId));

      const [member] = await db
        .insert(groupMembers)
        .values({
          groupId: input.groupId,
          repoId: input.repoId,
          orderIndex: (maxOrder?.max ?? -1) + 1,
        })
        .onConflictDoNothing({ target: [groupMembers.groupId, groupMembers.repoId] })
        .returning();

      if (!member) throw new TRPCError({ code: "CONFLICT", message: "仓库已在该分组中" });
      return member;
    }),

  /**
   * 从分组中移除仓库
   */
  remove: authenticatedProcedure
    .input(
      z.object({
        groupId: z.number(),
        repoId: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await requireOwnedGroup(db, userId, input.groupId);

      await db
        .delete(groupMembers)
        .where(
          and(
            eq(groupMembers.groupId, input.groupId),
            eq(groupMembers.repoId, input.repoId)
          )
        );

      return { success: true };
    }),

  /**
   * 移动仓库到另一个分组
   */
  move: authenticatedProcedure
    .input(moveGroupMemberSchema)
    .mutation(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      return db.transaction(async (tx) => {
        await requireOwnedGroup(tx, userId, input.fromGroupId);
        await requireOwnedGroup(tx, userId, input.toGroupId);
        await requireOwnedRepositories(tx, userId, [input.repoId]);

        const [member] = await tx
          .select({ id: groupMembers.id })
          .from(groupMembers)
          .where(and(eq(groupMembers.groupId, input.fromGroupId), eq(groupMembers.repoId, input.repoId)))
          .for("update");
        if (!member) {
          throw new TRPCError({ code: "NOT_FOUND", message: "仓库不在原分组中" });
        }

        const [maxOrder] = await tx
          .select({ max: sql<number>`MAX(${groupMembers.orderIndex})` })
          .from(groupMembers)
          .where(eq(groupMembers.groupId, input.toGroupId));

        const [newMember] = await tx
          .insert(groupMembers)
          .values({
            groupId: input.toGroupId,
            repoId: input.repoId,
            orderIndex: (maxOrder?.max ?? -1) + 1,
          })
          .onConflictDoNothing({ target: [groupMembers.groupId, groupMembers.repoId] })
          .returning();
        if (!newMember) {
          throw new TRPCError({ code: "CONFLICT", message: "仓库已在该分组中" });
        }

        await tx.delete(groupMembers).where(eq(groupMembers.id, member.id));
        return newMember;
      });
    }),

  /**
   * 设置分组内仓库顺序
   */
  reorder: authenticatedProcedure
    .input(reorderGroupMembersSchema)
    .mutation(async ({ ctx, input }) => {
      requireGroupBatchSize(input.repoIds.length);
      if (new Set(input.repoIds).size !== input.repoIds.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "排序列表不能包含重复仓库" });
      }

      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await db.transaction(async (tx) => {
        await requireOwnedGroup(tx, userId, input.groupId);
        await requireOwnedRepositories(tx, userId, input.repoIds);

        for (const [index, repoId] of input.repoIds.entries()) {
          await tx
            .update(groupMembers)
            .set({ orderIndex: index })
            .where(and(eq(groupMembers.groupId, input.groupId), eq(groupMembers.repoId, repoId)));
        }
      });

      return { success: true };
    }),

  /**
   * 批量添加仓库到分组
   */
  batchAdd: authenticatedProcedure
    .input(batchAddGroupMembersSchema)
    .mutation(async ({ ctx, input }) => {
      requireGroupBatchSize(input.repoIds.length);
      const uniqueRepoIds = [...new Set(input.repoIds)];
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);
      await db.transaction(async (tx) => {
        await requireOwnedGroup(tx, userId, input.groupId);
        await requireOwnedRepositories(tx, userId, uniqueRepoIds);

        // 获取最大 orderIndex
        const [maxOrder] = await tx
          .select({ max: sql<number>`MAX(${groupMembers.orderIndex})` })
          .from(groupMembers)
          .where(eq(groupMembers.groupId, input.groupId));

        let orderIndex = (maxOrder?.max ?? -1) + 1;

        // 批量插入（忽略已存在的）
        for (const repoId of uniqueRepoIds) {
          await tx
            .insert(groupMembers)
            .values({
              groupId: input.groupId,
              repoId,
              orderIndex: orderIndex++,
            })
            .onConflictDoNothing();
        }
      });

      return { success: true };
    }),
});

/**
 * 查询路由
 */
export const groupsQueryRouter = router({
  /**
   * 获取仓库所属的所有分组
   */
  getRepoGroups: authenticatedProcedure
    .input(z.object({ repoId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      // 获取仓库所属的分组成员记录
      const members = await db
        .select({ groupId: groupMembers.groupId })
        .from(groupMembers)
        .innerJoin(
          userWatchedRepositories,
          and(
            eq(userWatchedRepositories.repoId, groupMembers.repoId),
            eq(userWatchedRepositories.userId, userId),
            eq(userWatchedRepositories.isArchived, false),
          ),
        )
        .where(eq(groupMembers.repoId, input.repoId));

      if (members.length === 0) {
        return [];
      }

      // 获取分组信息
      const groupIds = members.map((m) => m.groupId);
      const groups = await db
        .select()
        .from(repositoryGroups)
        .where(
          and(
            inArray(repositoryGroups.id, groupIds),
            eq(repositoryGroups.userId, userId)
          )
        )
        .orderBy(repositoryGroups.orderIndex);

      return groups;
    }),

  /**
   * 获取未分组的仓库
   */
  getUngroupedRepos: authenticatedProcedure.query(async ({ ctx }) => {
    const db = ctx.db;
    const userId = await resolveRequestUserId(ctx);

    // 用户仓库关联是可见性边界；只排除当前用户已经分组的仓库。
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
          eq(userWatchedRepositories.isArchived, false),
        ),
      )
      .where(and(
        isRealGitHubRepository,
        sql`NOT EXISTS (
          SELECT 1
          FROM group_members member
          INNER JOIN repository_groups owned_group ON owned_group.id = member.group_id
          WHERE member.repo_id = ${repositories.id}
            AND owned_group.user_id = ${userId}
        )`,
      ))
      .orderBy(desc(repositories.stars));

    return repos.map((repo) => ({
      ...repo,
      priority: repo.priority ?? 0,
      latestMergedPrAt: repo.latestMergedPrAt?.toISOString() ?? null,
      contributionSignalsFetchedAt: repo.contributionSignalsFetchedAt?.toISOString() ?? null,
    }));
  }),

  /**
   * 搜索分组
   */
  searchGroups: authenticatedProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const db = ctx.db;
      const userId = await resolveRequestUserId(ctx);

      return db
        .select()
        .from(repositoryGroups)
        .where(
          and(
            eq(repositoryGroups.userId, userId),
            or(
              ilike(repositoryGroups.name, `%${input.query}%`),
              ilike(repositoryGroups.description, `%${input.query}%`)
            )
          )
        )
        .orderBy(repositoryGroups.orderIndex);
    }),
});
