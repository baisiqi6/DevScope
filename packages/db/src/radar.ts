/**
 * 技术雷达候选池操作。
 */

import { createHash } from "node:crypto";
import { isRealGitHubRepository } from "./repository-identity";
import { and, asc, desc, eq, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { normalizeGitHubRepositoryId } from "@devscope/shared";
import {
  githubDiscoveryEntries,
  githubDiscoverySnapshots,
  radarCandidates,
  repositories,
  userWatchedRepositories,
  type GitHubDiscoveryEntry,
  type GitHubDiscoverySnapshot,
  type NewGitHubDiscoveryEntry,
  type RadarCandidate,
} from "./schema";
import type { Db } from "./index";

export interface UpsertRadarCandidateInput {
  userId: number;
  githubRepoId?: string | null;
  fullName: string;
  name: string;
  owner: string;
  url?: string;
  description?: string | null;
  language?: string | null;
  stars?: number;
  forks?: number;
  openIssues?: number;
  source: string;
  evidence: Record<string, unknown>;
  deterministicScore?: number | null;
  scoreBreakdown?: Record<string, number> | null;
  observedAt?: Date;
}

export interface RadarInterestProfile {
  totalRepositories: number;
  languages: Record<string, number>;
}

/**
 * 按 `(userId, fullName)` 聚合重复发现信号，不改变用户已经做出的状态选择。
 */
export async function upsertRadarCandidate(
  db: Db,
  input: UpsertRadarCandidateInput
): Promise<RadarCandidate> {
  const fullName = normalizeFullName(input.fullName);
  const [owner, name] = fullName.split("/");
  const observedAt = input.observedAt ?? new Date();
  const githubRepoId = input.githubRepoId
    ? normalizeGitHubRepositoryId(input.githubRepoId)
    : null;
  const metadataValues = {
    fullName,
    owner: input.owner.trim() || owner,
    name: input.name.trim() || name,
    url: input.url ?? `https://github.com/${fullName}`,
    description: input.description ?? null,
    language: input.language ?? null,
    stars: input.stars ?? 0,
    forks: input.forks ?? 0,
    openIssues: input.openIssues ?? 0,
    source: input.source,
    evidence: input.evidence,
    deterministicScore: input.deterministicScore ?? null,
    scoreBreakdown: input.scoreBreakdown ?? null,
    lastSeenAt: observedAt,
    updatedAt: observedAt,
  };

  if (!githubRepoId) {
    const [candidate] = await db
      .insert(radarCandidates)
      .values({
        userId: input.userId,
        githubRepoId: null,
        ...metadataValues,
        firstSeenAt: observedAt,
      })
      .onConflictDoUpdate({
        target: [radarCandidates.userId, radarCandidates.fullName],
        set: metadataValues,
      })
      .returning();

    if (!candidate) {
      throw new Error(`技术雷达候选写入失败: ${fullName}`);
    }
    return candidate;
  }

  return db.transaction(async (tx) => {
    const matches = await tx
      .select()
      .from(radarCandidates)
      .where(and(
        eq(radarCandidates.userId, input.userId),
        or(
          eq(radarCandidates.githubRepoId, githubRepoId),
          eq(radarCandidates.fullName, fullName),
        ),
      ))
      .for("update");
    const idMatch = matches.find((row) => row.githubRepoId === githubRepoId);
    const nameMatch = matches.find((row) => row.fullName === fullName);

    if (idMatch && nameMatch && idMatch.id !== nameMatch.id) {
      throw new Error(`技术雷达身份冲突: ${githubRepoId} 与 ${fullName} 分属不同候选`);
    }
    if (nameMatch?.githubRepoId && nameMatch.githubRepoId !== githubRepoId) {
      throw new Error(`技术雷达名称冲突: ${fullName} 已属于 ${nameMatch.githubRepoId}`);
    }

    const existing = idMatch ?? nameMatch;
    if (existing) {
      const [candidate] = await tx
        .update(radarCandidates)
        .set({ githubRepoId, ...metadataValues })
        .where(eq(radarCandidates.id, existing.id))
        .returning();
      if (!candidate) {
        throw new Error(`技术雷达候选更新失败: ${fullName}`);
      }
      return candidate;
    }

    const [candidate] = await tx
      .insert(radarCandidates)
      .values({
        userId: input.userId,
        githubRepoId,
        ...metadataValues,
        firstSeenAt: observedAt,
      })
      .returning();
    if (!candidate) {
      throw new Error(`技术雷达候选写入失败: ${fullName}`);
    }
    return candidate;
  });
}

/** 从当前用户已关注仓库中提取轻量语言偏好，不引入第二套画像数据。 */
export async function getRadarInterestProfile(
  db: Db,
  userId: number,
): Promise<RadarInterestProfile> {
  const rows = await db
    .select({
      language: repositories.language,
      count: sql<number>`count(*)::int`,
    })
    .from(userWatchedRepositories)
    .innerJoin(repositories, eq(repositories.id, userWatchedRepositories.repoId))
    .where(and(
      eq(userWatchedRepositories.userId, userId),
      isRealGitHubRepository,
      isNotNull(repositories.language),
    ))
    .groupBy(repositories.language);

  const languages: Record<string, number> = {};
  let totalRepositories = 0;
  for (const row of rows) {
    const count = Number(row.count);
    totalRepositories += count;
    if (row.language) {
      languages[row.language.toLowerCase()] = count;
    }
  }

  return { totalRepositories, languages };
}

/** 当前用户的发现榜候选；已 dismiss 的条目不再展示。 */
export async function listRadarCandidates(
  db: Db,
  userId: number,
  limit = 50,
): Promise<RadarCandidate[]> {
  return db
    .select()
    .from(radarCandidates)
    .where(and(
      sql`${radarCandidates.userId} = ${userId}`,
      ne(radarCandidates.status, "dismissed"),
    ))
    .orderBy(
      sql`${radarCandidates.deterministicScore} DESC NULLS LAST`,
      desc(radarCandidates.stars),
      desc(radarCandidates.lastSeenAt),
    )
    .limit(Math.max(1, Math.min(limit, 100)));
}

function normalizeFullName(fullName: string): string {
  const normalized = fullName.trim().toLowerCase();
  const parts = normalized.split("/");

  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    throw new Error(`无效 GitHub 仓库全名: ${fullName}`);
  }

  return normalized;
}

export interface SaveSharedGitHubDiscoverySnapshotInput {
  source: string;
  snapshotDate: string;
  queryFingerprint?: string;
  query: string;
  fetchedAt: Date;
  entries: Array<Omit<NewGitHubDiscoveryEntry, "id" | "snapshotId" | "createdAt">>;
}

export interface SharedGitHubDiscoverySnapshotWithEntries {
  snapshot: GitHubDiscoverySnapshot;
  entries: GitHubDiscoveryEntry[];
}

export function computeDiscoveryQueryFingerprint(query: string): string {
  return createHash("sha256").update(query).digest("hex");
}

/** 同源、同日期、同查询的快照在同一事务中整体替换。 */
export async function saveSharedGitHubDiscoverySnapshot(
  db: Db,
  input: SaveSharedGitHubDiscoverySnapshotInput,
): Promise<SharedGitHubDiscoverySnapshotWithEntries> {
  if (input.entries.length === 0) throw new Error("不能保存空的 GitHub 发现快照");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.snapshotDate)) throw new Error("无效 GitHub 发现快照日期");

  const uniqueNames = new Set<string>();
  const rankedEntries = input.entries.flatMap((entry, index) => {
    if (entry.rank !== index + 1) throw new Error("GitHub 发现排名必须从 1 连续递增");
    const key = entry.fullName.toLowerCase();
    if (uniqueNames.has(key)) return [];
    uniqueNames.add(key);
    return [{ ...entry, rank: uniqueNames.size }];
  });

  return db.transaction(async (tx) => {
    const values = { query: input.query, fetchedAt: input.fetchedAt, entryCount: rankedEntries.length };
    const [snapshot] = await tx.insert(githubDiscoverySnapshots)
      .values({
        source: input.source,
        snapshotDate: input.snapshotDate,
        queryFingerprint: input.queryFingerprint ?? computeDiscoveryQueryFingerprint(input.query),
        ...values,
      })
      .onConflictDoUpdate({
        target: [
          githubDiscoverySnapshots.source,
          githubDiscoverySnapshots.snapshotDate,
          githubDiscoverySnapshots.queryFingerprint,
        ],
        set: { ...values, updatedAt: new Date() },
      })
      .returning();
    if (!snapshot) throw new Error("GitHub 发现快照写入失败");

    await tx.delete(githubDiscoveryEntries).where(eq(githubDiscoveryEntries.snapshotId, snapshot.id));
    const entries = await tx.insert(githubDiscoveryEntries)
      .values(rankedEntries.map((entry) => ({ ...entry, snapshotId: snapshot.id })))
      .returning();
    entries.sort((a, b) => a.rank - b.rank);
    return { snapshot, entries };
  });
}

export async function getLatestSharedGitHubDiscoverySnapshot(
  db: Pick<Db, "select">,
  source = "github_search",
): Promise<SharedGitHubDiscoverySnapshotWithEntries | null> {
  const latestId = db.select({ id: githubDiscoverySnapshots.id }).from(githubDiscoverySnapshots)
    .where(eq(githubDiscoverySnapshots.source, source))
    .orderBy(desc(githubDiscoverySnapshots.fetchedAt), desc(githubDiscoverySnapshots.id))
    .limit(1);
  const rows = await db.select({ snapshot: githubDiscoverySnapshots, entry: githubDiscoveryEntries })
    .from(githubDiscoverySnapshots)
    .leftJoin(githubDiscoveryEntries, eq(githubDiscoveryEntries.snapshotId, githubDiscoverySnapshots.id))
    .where(eq(githubDiscoverySnapshots.id, latestId))
    .orderBy(asc(githubDiscoveryEntries.rank));

  if (rows.length === 0) return null;
  return { snapshot: rows[0].snapshot, entries: rows.flatMap(({ entry }) => entry ? [entry] : []) };
}

export async function pruneExpiredSharedDiscoverySnapshots(
  db: Pick<Db, "delete">,
  { retentionDays = 90, now = new Date() }: { retentionDays?: number; now?: Date } = {},
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const deleted = await db.delete(githubDiscoverySnapshots)
    .where(lt(githubDiscoverySnapshots.fetchedAt, cutoff))
    .returning({ id: githubDiscoverySnapshots.id });
  return deleted.length;
}
