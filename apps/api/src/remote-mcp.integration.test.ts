import {
  auditEvents,
  createPersonalAccessToken,
  groupMembers,
  repositoryGroups,
  repositories,
  revokePersonalAccessToken,
  users,
  userWatchedRepositories,
  type Db,
} from "@devscope/db";
import { eq, sql } from "drizzle-orm";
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

  beforeAll(async () => {
    expect(process.env.TEST_DATABASE_ADMIN_URL).toBeDefined();
    expect(new URL(connectionString!).pathname).toMatch(/^\/devscope_test_[a-f0-9]{12}$/);
    pool = new pg.Pool({ connectionString, max: 3 });
    db = drizzle(pool);
    const version = await pool.query<{ version: string }>("select current_setting('server_version_num') as version");
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);

    app = buildApiApp({
      mode: "invite-beta", db, origin, sessionPepper: pepper, oauthCallbackUrl: origin + "/api/auth/oauth/callback",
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
});
