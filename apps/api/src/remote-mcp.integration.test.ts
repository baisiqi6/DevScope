import {
  auditEvents,
  createPersonalAccessToken,
  groupMembers,
  releases,
  repositoryGroups,
  repositories,
  revokePersonalAccessToken,
  users,
  userWatchedRepositories,
  type Db,
} from "@devscope/db";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApiApp } from "./app";

vi.mock("./env", () => { throw new Error("Integration must not load legacy .env files"); });
vi.mock("./scheduler", () => { throw new Error("Integration must not load the scheduler"); });

const connectionString = process.env.TEST_DATABASE_URL;
const origin = "https://devscope.test";
const pepper = "synthetic-remote-mcp-integration-pepper";

const contributionSignals = {
  openIssueCount: 0,
  openPrCount: 2,
  recentMergedPrCount: 5,
  recentExternalMergedPrCount: 1,
  latestMergedPrAt: "2026-08-18T00:00:00.000Z",
  aiPolicyFiles: ["AGENTS.md"],
  aiPolicyExcerpts: [{ path: "AGENTS.md", excerpt: "Review AI patches." }],
  contributionSignalsFetchedAt: "2026-08-19T00:00:00.000Z",
};

describe.skipIf(!connectionString)("Remote MCP over Fastify and isolated PostgreSQL 16", () => {
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let a: { id: number };
  let b: { id: number };
  let repoA: { id: number; fullName: string };
  let repoB: { id: number; fullName: string };
  let readA: Awaited<ReturnType<typeof createPersonalAccessToken>>;
  let writeA: typeof readA;
  let readB: typeof readA;
  const now = new Date();

  beforeAll(async () => {
    expect(process.env.TEST_DATABASE_ADMIN_URL).toBeDefined();
    expect(new URL(connectionString!).pathname).toMatch(/^\/devscope_test_[a-f0-9]{12}$/);
    pool = new pg.Pool({ connectionString, max: 3 });
    db = drizzle(pool);
    const version = await pool.query<{ version: string }>("select current_setting('server_version_num') as version");
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);

    app = buildApiApp({
      mode: "invite-beta", db, origin, sessionPepper: pepper, oauthCallbackUrl: origin + "/api/auth/oauth/callback",
      now: () => now,
      oauthProvider: { buildAuthorizeUrl: vi.fn(), exchangeCode: vi.fn(), fetchViewer: vi.fn() },
    });
    [a, b] = await db.insert(users).values([{ name: "Remote MCP A" }, { name: "Remote MCP B" }]).returning();
    [repoA, repoB] = await db.insert(repositories).values(["a", "b"].map((name, index) => ({
      name, owner: "remote-mcp", fullName: "remote-mcp/" + name,
      url: "https://github.com/remote-mcp/" + name, githubRepositoryId: String(840010 + index),
      ...(index === 0 ? {
        ...contributionSignals,
        latestMergedPrAt: new Date(contributionSignals.latestMergedPrAt),
        contributionSignalsFetchedAt: new Date(contributionSignals.contributionSignalsFetchedAt),
      } : {}),
    }))).returning();
    await db.insert(userWatchedRepositories).values([
      { userId: a.id, repoId: repoA.id, repoFullName: repoA.fullName, notes: "A note" },
      { userId: b.id, repoId: repoB.id, repoFullName: repoB.fullName, notes: "B note" },
    ]);
    readA = await createPersonalAccessToken(db, { userId: a.id, pepper, label: "A read" });
    writeA = await createPersonalAccessToken(db, { userId: a.id, pepper, label: "A write", scope: "write" });
    readB = await createPersonalAccessToken(db, { userId: b.id, pepper, label: "B read" });
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (app) await db.execute(sql`TRUNCATE audit_events, users, repositories CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  function call(token: string, name: string, args: object) {
    return app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
  }

  async function tool(token: string, name: string, args: object) {
    const response = await call(token, name, args);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ result: { content: { text: string }[]; isError?: boolean } }>().result;
  }

  function toolData(result: Awaited<ReturnType<typeof tool>>): unknown {
    expect(result.isError, result.content[0].text).toBeUndefined();
    return JSON.parse(result.content[0].text);
  }

  const audit = (action: string) => db.select().from(auditEvents).where(eq(auditEvents.action, action));

  it("only lists and reads the calling user's watched repositories", async () => {
    for (const [pat, own, other] of [[readA, repoA, repoB], [readB, repoB, repoA]] as const) {
      expect(toolData(await tool(pat.token, "devscope_list_repositories", {})))
        .toEqual([expect.objectContaining({ id: own.id, fullName: own.fullName })]);
      expect(toolData(await tool(pat.token, "devscope_get_repository", { repoId: own.id })))
        .toMatchObject({ id: own.id, fullName: own.fullName });
      expect(await tool(pat.token, "devscope_get_repository", { repoId: other.id }))
        .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    }
  });

  it("exposes contribution signals in list, detail and group tools for the owning PAT", async () => {
    const [group] = await db.insert(repositoryGroups).values({ name: "Signals", userId: a.id }).returning();
    await db.insert(groupMembers).values({ groupId: group.id, repoId: repoA.id });
    expect(toolData(await tool(readA.token, "devscope_list_repositories", {})))
      .toEqual([expect.objectContaining(contributionSignals)]);
    expect(toolData(await tool(readA.token, "devscope_get_repository", { repoId: repoA.id })))
      .toMatchObject(contributionSignals);
    expect(toolData(await tool(readB.token, "devscope_get_repository", { repoId: repoB.id })))
      .toMatchObject({ openIssueCount: null, aiPolicyExcerpts: null, contributionSignalsFetchedAt: null });
    for (const name of ["devscope_get_group_members", "devscope_get_aggregate_group_members"]) {
      expect(toolData(await tool(readA.token, name, { groupId: group.id }))).toMatchObject({
        members: [{ repository: contributionSignals }],
      });
    }
  });

  it("returns a group digest with a read PAT and hides another tenant's group", async () => {
    const [root] = await db.insert(repositoryGroups).values({ name: "Digest root", userId: b.id }).returning();
    const [child] = await db.insert(repositoryGroups)
      .values({ name: "Digest child", userId: b.id, parentId: root.id }).returning();
    await db.insert(groupMembers).values({ groupId: child.id, repoId: repoB.id });
    const id = 9007199254740995n;
    await db.insert(releases).values({
      repoId: repoB.id, id, tagName: "v2", name: "Release", author: "maintainer",
      createdAt: now, publishedAt: null,
      url: "https://api.github.com/repos/remote-mcp/b/releases/" + id,
      htmlUrl: "https://github.com/remote-mcp/b/releases/tag/v2", assets: [],
    });

    const name = "devscope_get_group_activity_digest";
    expect(toolData(await tool(readB.token, name, { groupId: root.id }))).toMatchObject({
      group: { id: root.id, directRepoCount: 0, aggregateRepoCount: 1, includeSubgroups: true },
      window: { days: 7, until: now.toISOString() },
      summary: { releaseCount: 1, activeRepoCount: 1, staleRepoCount: 1 },
      recentReleases: [{
        id: id.toString(), repoId: repoB.id, publishedAt: null,
        sourceGroups: [{ groupId: child.id, groupName: child.name, isDirect: false }],
      }],
    });
    expect(toolData(await tool(readB.token, name, { groupId: root.id, days: 30, includeSubgroups: false })))
      .toMatchObject({ window: { days: 30 }, summary: { repoCount: 0 }, recentReleases: [] });
    expect(await tool(readA.token, name, { groupId: root.id }))
      .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
  });

  it("enforces write scope, repository ownership and revocation with PAT audit events", async () => {
    const update = "devscope_update_repo_note";
    const get = "devscope_get_repository";
    expect(await tool(readA.token, update, { repoId: repoA.id, note: "denied" }))
      .toMatchObject({ isError: true, content: [{ text: "Forbidden" }] });
    expect(toolData(await tool(readA.token, get, { repoId: repoA.id }))).toMatchObject({ note: "A note" });
    expect(await audit("pat.scope_denied")).toEqual([expect.objectContaining({
      actorUserId: a.id,
      targetId: String(readA.pat.id),
      metadata: { reason: "write_scope_required", method: "POST", path: "/trpc/updateRepoNote" },
    })]);

    expect(toolData(await tool(writeA.token, update, { repoId: repoA.id, note: "updated by A" })))
      .toEqual({ success: true });
    expect(await tool(writeA.token, update, { repoId: repoB.id, note: "cross-user write" }))
      .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    expect(toolData(await tool(readA.token, get, { repoId: repoA.id }))).toMatchObject({ note: "updated by A" });
    expect(toolData(await tool(readB.token, get, { repoId: repoB.id }))).toMatchObject({ note: "B note" });

    await revokePersonalAccessToken(db, { userId: a.id, tokenId: writeA.pat.id });
    const revoked = await call(writeA.token, "devscope_health", {});
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json()).toEqual({ error: "AUTHENTICATION_REQUIRED" });
    expect(await audit("pat.auth_failed")).toEqual([expect.objectContaining({
      targetId: writeA.pat.tokenPrefix,
      metadata: { tokenPrefix: writeA.pat.tokenPrefix, method: "POST", path: "/mcp" },
    })]);
  });

  it("combines repository filters, sorts each field in both directions, and isolates group membership", async () => {
    const [root] = await db.insert(repositoryGroups).values({ name: "Filter root", userId: a.id }).returning();
    const [child, foreign] = await db.insert(repositoryGroups).values([
      { name: "Filter child", userId: a.id, parentId: root.id },
      { name: "Foreign group", userId: b.id },
    ]).returning();
    const early = new Date("2026-08-17T00:00:00Z");
    const late = new Date("2026-08-18T00:00:00Z");
    const [first, second, third, archived] = await db.insert(repositories).values([
      {
        name: "first", stars: 8, forks: 4, language: "TypeScript", licenseStatus: "standard_open_source" as const,
        openPrCount: 2, recentMergedPrCount: 4, recentExternalMergedPrCount: 3,
        lastFetchedAt: early, latestMergedPrAt: early, aiPolicyFiles: ["docs/AI_POLICY.md"],
      },
      {
        name: "Second", description: "A distinctive description", stars: 8, forks: 8, language: "Rust",
        licenseStatus: "no_license" as const, openPrCount: 0, recentMergedPrCount: 4,
        recentExternalMergedPrCount: 1, lastFetchedAt: late, latestMergedPrAt: late,
        aiPolicyFiles: ["docs/AIXPOLICY.md"],
      },
      {
        name: "third", stars: null, forks: null, recentMergedPrCount: 0, recentExternalMergedPrCount: 0,
      },
      { name: "archived", stars: 99 },
    ].map((repo, index) => ({
      ...repo, owner: "remote-mcp", fullName: "remote-mcp/" + repo.name,
      url: "https://github.com/remote-mcp/" + repo.name, githubRepositoryId: String(840020 + index),
    }))).returning();
    await db.insert(userWatchedRepositories).values([
      { userId: a.id, repoId: first.id, repoFullName: first.fullName, notes: "50%_\\Signal", starredAt: late, priority: 8 },
      { userId: a.id, repoId: second.id, repoFullName: second.fullName, starredAt: early, priority: 4 },
      { userId: a.id, repoId: third.id, repoFullName: third.fullName, priority: null },
      { userId: a.id, repoId: archived.id, repoFullName: archived.fullName, priority: 100, isArchived: true },
    ]);
    await db.insert(groupMembers).values([
      { groupId: root.id, repoId: first.id },
      { groupId: child.id, repoId: first.id },
      { groupId: child.id, repoId: second.id },
      { groupId: child.id, repoId: third.id },
      { groupId: root.id, repoId: archived.id },
      { groupId: root.id, repoId: repoB.id },
    ]);

    const list = "devscope_list_repositories";
    async function ids(filters: object = {}) {
      const rows = toolData(await tool(readA.token, list, { groupId: root.id, ...filters })) as { id: number }[];
      return rows.map(({ id }) => id);
    }
    expect(await ids()).toEqual([second.id, first.id, third.id]);
    expect(await ids({ includeSubgroups: false })).toEqual([first.id]);
    expect(await ids({
      search: "50%_\\SIGNAL", language: "typescript", licenseStatus: "standard_open_source", minPriority: 8,
      maxOpenPrs: 2, minExternalPrRatio: 0.75, hasAiPolicyFile: "ai_policy.md",
      sortBy: "priority", sortOrder: "asc",
    })).toEqual([first.id]);
    expect(await ids({ search: "remote-mcp/SECOND" })).toEqual([second.id]);
    expect(await ids({ search: "DISTINCTIVE DESCRIPTION" })).toEqual([second.id]);
    expect(await ids({ search: "50%_\\Signa_" })).toEqual([]);
    expect(await ids({ hasAiPolicyFile: "DOCS/ai_policy.md" })).toEqual([first.id]);
    expect(await ids({ hasAiPolicyFile: "AI_POLICY.md" })).toEqual([first.id]);
    expect(await ids({ hasAiPolicyFile: "AI%POLICY.md" })).toEqual([]);
    expect(await ids({ maxOpenPrs: 0 })).toEqual([second.id]);
    expect(await ids({ minExternalPrRatio: 0 })).toEqual([second.id, first.id]);
    expect(await ids({ minPriority: 0 })).toEqual([second.id, first.id, third.id]);
    expect(await ids({ limit: 1, offset: 1 })).toEqual([first.id]);
    for (const includeSubgroups of [true, false]) {
      expect(await tool(readA.token, list, { groupId: foreign.id, includeSubgroups }))
        .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
      expect(await tool(readA.token, list, { groupId: 2147483647, includeSubgroups }))
        .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    }
    for (const [sortBy, asc, desc] of [
      ["stars", [second.id, first.id, third.id], [second.id, first.id, third.id]],
      ["name", [first.id, second.id, third.id], [third.id, second.id, first.id]],
      ["forks", [first.id, second.id, third.id], [second.id, first.id, third.id]],
      ["priority", [third.id, second.id, first.id], [first.id, second.id, third.id]],
      ["lastFetchedAt", [first.id, second.id, third.id], [second.id, first.id, third.id]],
      ["starredAt", [second.id, first.id, third.id], [first.id, second.id, third.id]],
      ["openPrCount", [second.id, first.id, third.id], [first.id, second.id, third.id]],
      ["externalPrRatio", [second.id, first.id, third.id], [first.id, second.id, third.id]],
      ["latestMergedPrAt", [first.id, second.id, third.id], [second.id, first.id, third.id]],
    ] as const) {
      expect(await ids({ sortBy, sortOrder: "asc" }), sortBy).toEqual(asc);
      expect(await ids({ sortBy, sortOrder: "desc" }), sortBy).toEqual(desc);
    }
    expect(await ids({ sortBy: "name", sortOrder: "asc", limit: 1 })).toEqual([first.id]);
    expect(await ids({ sortBy: "name", sortOrder: "asc", limit: 2, offset: 1 })).toEqual([second.id, third.id]);
    expect(await ids({ sortBy: "name", sortOrder: "desc", limit: 1 })).toEqual([third.id]);
    expect(await ids({ sortBy: "name", sortOrder: "desc", limit: 2, offset: 1 })).toEqual([second.id, first.id]);
  });

  it("allows Release reads and requires write scope to change a tenant's own repository priority", async () => {
    const sharedWithB = { userId: b.id, repoId: repoA.id, repoFullName: repoA.fullName, priority: 17 };
    await db.insert(userWatchedRepositories).values(sharedWithB);
    const releaseId = 9007199254740993n;
    await db.insert(releases).values({
      repoId: repoA.id, id: releaseId, tagName: "v1", name: "Release", author: "maintainer",
      createdAt: new Date("2026-08-18T00:00:00Z"),
      url: "https://api.github.com/repos/remote-mcp/a/releases/" + releaseId,
      htmlUrl: "https://github.com/remote-mcp/a/releases/tag/v1", assets: [],
    });
    const write = await createPersonalAccessToken(db, { userId: a.id, pepper, label: "Priority writer", scope: "write" });
    const releasesTool = "devscope_get_repository_releases";
    const priorityTool = "devscope_update_repo_priority";
    const args = { repoId: repoA.id, priority: 42 };
    expect(toolData(await tool(readA.token, releasesTool, { repoId: repoA.id, limit: 1 })))
      .toEqual([expect.objectContaining({ id: releaseId.toString(), publishedAt: null })]);
    expect(await tool(readA.token, releasesTool, { repoId: repoB.id }))
      .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    expect(await tool(readA.token, priorityTool, args))
      .toMatchObject({ isError: true, content: [{ text: "Forbidden" }] });
    expect(await audit("pat.scope_denied")).toContainEqual(expect.objectContaining({
      actorUserId: a.id, targetId: String(readA.pat.id),
      metadata: { reason: "write_scope_required", method: "POST", path: "/trpc/updateRepoPriority" },
    }));
    expect(toolData(await tool(write.token, priorityTool, args))).toEqual({ success: true, ...args });
    expect(await tool(write.token, priorityTool, { ...args, repoId: repoB.id }))
      .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    const get = "devscope_get_repository";
    expect(toolData(await tool(readA.token, get, { repoId: repoA.id }))).toMatchObject({ priority: 42 });
    expect(toolData(await tool(readB.token, get, { repoId: repoA.id }))).toMatchObject({ priority: 17 });

    const watchedByA = and(eq(userWatchedRepositories.userId, a.id), eq(userWatchedRepositories.repoId, repoA.id));
    await db.update(userWatchedRepositories).set({ isArchived: true }).where(watchedByA);
    expect(await tool(write.token, priorityTool, { ...args, priority: 99 }))
      .toMatchObject({ isError: true, content: [{ text: "Resource not found" }] });
    const [archivedWatch] = await db.select({ priority: userWatchedRepositories.priority })
      .from(userWatchedRepositories).where(watchedByA);
    expect(archivedWatch.priority).toBe(42);
  });
});
