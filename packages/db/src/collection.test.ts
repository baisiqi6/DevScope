import { describe, expect, it, vi } from "vitest";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { insertReleases, semanticSearchRepoChunks } from "./collection";
import type { Db } from "./index";
import type { RepoChunk } from "./schema";

function release(id: number | string) {
  return {
    id,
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
  };
}

function insertDb() {
  const returning = vi.fn().mockResolvedValue([]);
  const values = vi.fn(() => ({ returning }));
  const insert = vi.fn(() => ({ values }));

  return { db: { insert }, values };
}

describe("insertReleases", () => {
  it("将超过 int4 上限的十进制 GitHub ID 无损写成 bigint", async () => {
    const { db, values } = insertDb();

    await insertReleases(db as never, 7, [release("2147483648")]);

    expect(values).toHaveBeenCalledWith([
      expect.objectContaining({ id: 2147483648n, repoId: 7 }),
    ]);
  });

  it("拒绝已经超出 JavaScript 安全整数范围的 number", async () => {
    const { db } = insertDb();

    await expect(
      insertReleases(db as never, 7, [release(Number.MAX_SAFE_INTEGER + 1)]),
    ).rejects.toThrow(/safe integer/i);
  });

  it("拒绝非十进制字符串而不是截断或哈希", async () => {
    const { db } = insertDb();

    await expect(
      insertReleases(db as never, 7, [release("release-v1")]),
    ).rejects.toThrow(/decimal/i);
  });

  it("接受 PostgreSQL bigint 最大值", async () => {
    const { db, values } = insertDb();

    await insertReleases(db as never, 7, [release("9223372036854775807")]);

    expect(values).toHaveBeenCalledWith([
      expect.objectContaining({ id: 9223372036854775807n, repoId: 7 }),
    ]);
  });

  it("拒绝超过 PostgreSQL bigint 范围的 ID", async () => {
    const { db } = insertDb();

    await expect(
      insertReleases(db as never, 7, [release("9223372036854775808")]),
    ).rejects.toThrow(/PostgreSQL bigint range/i);
  });
});

function semanticSearchDb() {
  const limit = vi.fn<(count: number) => Promise<RepoChunk[]>>();
  const orderBy = vi.fn((_distance: SQL) => ({ limit }));
  const where = vi.fn((_condition: SQL) => ({ orderBy }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));

  return { db: { select } as unknown as Db, select, where, orderBy, limit };
}

function repoChunk(id: number, content: string): RepoChunk {
  return {
    id,
    repoId: 7,
    content,
    chunkType: "readme",
    sourceId: null,
    chunkIndex: id - 1,
    embedding: [1, 2],
    tokenCount: Math.ceil(content.length / 4),
    createdAt: new Date("2026-08-17T00:00:00Z"),
  };
}

describe("semanticSearchRepoChunks", () => {
  const dialect = new PgDialect();

  it.each([0, -1])("limit 为 %s 时不查询", async (count) => {
    const { db, select } = semanticSearchDb();

    await expect(semanticSearchRepoChunks(db, 7, [1, 2], count)).resolves.toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it("查询向量为空时不查询", async () => {
    const { db, select } = semanticSearchDb();

    await expect(semanticSearchRepoChunks(db, 7, [])).resolves.toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("拒绝向量中的 %s", async (value) => {
    const { db, select } = semanticSearchDb();

    await expect(semanticSearchRepoChunks(db, 7, [1, value])).rejects.toThrow(/finite/i);
    expect(select).not.toHaveBeenCalled();
  });

  it("主查询参数化向量，并保留每个修剪后内容的首个命中", async () => {
    const { db, where, orderBy, limit } = semanticSearchDb();
    const first = repoChunk(1, "a".repeat(42));
    const second = repoChunk(3, "b".repeat(42));
    limit.mockResolvedValueOnce([first, repoChunk(2, ` \n${first.content}\t`), second, repoChunk(4, "c".repeat(42))]);

    await expect(semanticSearchRepoChunks(db, 7, [1, 2], 2)).resolves.toEqual([first, second]);
    expect(limit.mock.calls).toEqual([[20]]);
    const primary = dialect.sqlToQuery(where.mock.calls[0][0]);
    expect(primary.sql).toMatch(/"repo_id" = \$1.*"embedding" is not null.*length\(btrim\(.*\)\) >= \$\d+/);
    expect(primary.params[0]).toBe(7);
    expect(primary.params.at(-1)).toBe(40);
    expect(dialect.sqlToQuery(orderBy.mock.calls[0][0])).toMatchObject({
      sql: '"repo_chunks"."embedding" <=> $1::vector',
      params: ["[1,2]"],
    });
  });

  it("只有主查询为空时才回退到同一仓库的非空有效向量块", async () => {
    const { db, where, limit } = semanticSearchDb();
    const first = repoChunk(1, "Short note");
    const second = repoChunk(3, "Other note");
    limit.mockResolvedValueOnce([]).mockResolvedValueOnce([first, repoChunk(2, ` ${first.content} `), second]);

    await expect(semanticSearchRepoChunks(db, 7, [1, 2], 50)).resolves.toEqual([first, second]);
    expect(limit.mock.calls).toEqual([[100], [100]]);
    const fallback = dialect.sqlToQuery(where.mock.calls[1][0]);
    expect(fallback.sql).toMatch(/"repo_id" = \$1.*"embedding" is not null.*length\(btrim\(.*\)\) > 0/);
    expect(fallback.params[0]).toBe(7);
  });
});
