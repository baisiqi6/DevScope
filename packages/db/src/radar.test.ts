import { describe, expect, it, vi } from "vitest";
import type { Db } from "./index";
import { githubDiscoveryEntries, githubDiscoverySnapshots } from "./schema";
import {
  computeDiscoveryQueryFingerprint,
  getRadarInterestProfile,
  listRadarCandidates,
  saveSharedGitHubDiscoverySnapshot,
  upsertRadarCandidate,
} from "./radar";

describe("技术雷达候选池", () => {
  it("标准化仓库全名并按用户与仓库执行 upsert", async () => {
    const observedAt = new Date("2026-07-16T01:00:00.000Z");
    const candidate = { id: 1, fullName: "owner/repo" };
    const returning = vi.fn().mockResolvedValue([candidate]);
    const onConflictDoUpdate = vi.fn(() => ({ returning }));
    const values = vi.fn(() => ({ onConflictDoUpdate }));
    const db = { insert: vi.fn(() => ({ values })) };

    await expect(upsertRadarCandidate(db as any, {
      userId: 7,
      fullName: " Owner/Repo ",
      owner: "Owner",
      name: "Repo",
      stars: 100,
      source: "github_search",
      evidence: { period: "7d" },
      observedAt,
    })).resolves.toBe(candidate);

    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7,
      fullName: "owner/repo",
      owner: "Owner",
      name: "Repo",
      url: "https://github.com/owner/repo",
      source: "github_search",
      firstSeenAt: observedAt,
      lastSeenAt: observedAt,
    }));
    expect(onConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
      set: expect.not.objectContaining({ status: expect.anything() }),
    }));
  });

  it("拒绝无效的 GitHub 仓库全名", async () => {
    await expect(upsertRadarCandidate({} as any, {
      userId: 7,
      fullName: "invalid",
      owner: "invalid",
      name: "invalid",
      source: "github_search",
      evidence: {},
    })).rejects.toThrow("无效 GitHub 仓库全名");
  });

  it("无 ID 的同名信号不会清空既有稳定 ID、状态或 firstSeenAt", async () => {
    const observedAt = new Date("2026-08-18T02:00:00Z");
    const candidate = {
      id: 1,
      githubRepoId: "123",
      fullName: "owner/repo",
      status: "watching",
      firstSeenAt: new Date("2026-08-01T00:00:00Z"),
    };
    const returning = vi.fn().mockResolvedValue([candidate]);
    const onConflictDoUpdate = vi.fn(() => ({ returning }));
    const values = vi.fn(() => ({ onConflictDoUpdate }));
    const db = { insert: vi.fn(() => ({ values })) };

    await expect(upsertRadarCandidate(db as any, {
      userId: 7,
      fullName: "owner/repo",
      owner: "owner",
      name: "repo",
      source: "fallback_source",
      evidence: {},
      observedAt,
    })).resolves.toBe(candidate);

    const conflictSet = onConflictDoUpdate.mock.calls[0][0].set;
    expect(conflictSet).not.toHaveProperty("githubRepoId");
    expect(conflictSet).not.toHaveProperty("status");
    expect(conflictSet).not.toHaveProperty("firstSeenAt");
  });

  it("同一 GitHub ID 改名时更新原候选且不覆盖状态和首次发现时间", async () => {
    const observedAt = new Date("2026-08-18T01:00:00Z");
    const existing = {
      id: 3,
      userId: 7,
      githubRepoId: "123",
      fullName: "old-owner/repo",
      status: "watching",
      firstSeenAt: new Date("2026-08-01T00:00:00Z"),
    };
    const updated = { ...existing, fullName: "new-owner/repo", lastSeenAt: observedAt };
    const set = vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([updated]),
      })),
    }));
    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ for: vi.fn().mockResolvedValue([existing]) })),
        })),
      })),
      update: vi.fn(() => ({ set })),
    };
    const db = { transaction: vi.fn((callback) => callback(tx)) };

    await expect(upsertRadarCandidate(db as any, {
      userId: 7,
      githubRepoId: "123",
      fullName: "new-owner/repo",
      owner: "new-owner",
      name: "repo",
      source: "github_search",
      evidence: { renamed: true },
      observedAt,
    })).resolves.toEqual(updated);

    expect(set).toHaveBeenCalledWith(expect.not.objectContaining({
      status: expect.anything(),
      firstSeenAt: expect.anything(),
    }));
  });

  it("按用户读取未 dismiss 的可解释候选", async () => {
    const candidates = [{ id: 1, deterministicScore: 80 }];
    const limit = vi.fn().mockResolvedValue(candidates);
    const orderBy = vi.fn(() => ({ limit }));
    const where = vi.fn(() => ({ orderBy }));
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({ where })),
      })),
    };

    await expect(listRadarCandidates(db as any, 7, 20)).resolves.toBe(candidates);
    expect(where).toHaveBeenCalled();
    expect(limit).toHaveBeenCalledWith(20);
  });

  it("从已关注仓库汇总语言兴趣画像", async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { language: "TypeScript", count: 3 },
      { language: "Rust", count: 1 },
      { language: null, count: 1 },
    ]);
    const where = vi.fn(() => ({ groupBy }));
    const innerJoin = vi.fn(() => ({ where }));
    const from = vi.fn(() => ({ innerJoin }));
    const db = { select: vi.fn(() => ({ from })) };

    await expect(getRadarInterestProfile(db as any, 7)).resolves.toEqual({
      totalRepositories: 5,
      languages: { typescript: 3, rust: 1 },
    });
    expect(where).toHaveBeenCalled();
  });
});

const entry = { rank: 1, fullName: "owner/repo", owner: "owner", name: "repo", url: "https://github.com/owner/repo" };
const input = {
  source: "github_search",
  snapshotDate: "2026-12-04",
  query: "stars:>=10",
  fetchedAt: new Date("2026-12-04T12:00:00Z"),
};

describe("shared discovery snapshots", () => {
  it("fingerprints the query as SHA-256 hex", () => {
    expect(computeDiscoveryQueryFingerprint("abc"))
      .toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it.each([{ entries: [] }, { entries: [{ ...entry, rank: 2 }] }])("rejects invalid entries before replacing a snapshot", async ({ entries }) => {
    const transaction = vi.fn();
    await expect(saveSharedGitHubDiscoverySnapshot({ transaction } as unknown as Db, { ...input, entries }))
      .rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("replaces entries in one transaction and keeps the first occurrence of a repository", async () => {
    const next = { ...entry, rank: 3, fullName: "owner/next", name: "next" };
    const entries = [{ ...entry, snapshotId: 1 }, { ...next, rank: 2, snapshotId: 1 }];
    const snapshot = { id: 1, entryCount: 2 };
    const snapshotValues = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({ returning: async () => [snapshot] })),
    }));
    const entryValues = vi.fn(() => ({ returning: async () => entries }));
    const tx = {
      insert: vi.fn().mockReturnValueOnce({ values: snapshotValues }).mockReturnValueOnce({ values: entryValues }),
      delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
    };
    const db = { transaction: async (work: (store: typeof tx) => Promise<unknown>) => work(tx) };

    await expect(saveSharedGitHubDiscoverySnapshot(db as unknown as Db, {
      ...input,
      entries: [entry, { ...entry, rank: 2, fullName: "Owner/Repo" }, next],
    })).resolves.toEqual({ snapshot, entries });
    expect(tx.insert.mock.calls).toEqual([[githubDiscoverySnapshots], [githubDiscoveryEntries]]);
    expect(tx.delete).toHaveBeenCalledWith(githubDiscoveryEntries);
    expect(tx.delete.mock.invocationCallOrder[0]).toBeLessThan(entryValues.mock.invocationCallOrder[0]);
    expect(snapshotValues).toHaveBeenCalledWith(expect.objectContaining({ entryCount: 2 }));
    expect(entryValues).toHaveBeenCalledWith(entries);
  });
});
