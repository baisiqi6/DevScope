import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, like, sql } from "drizzle-orm";
import * as schema from "@devscope/db";
import { closeDb, createDb } from "@devscope/db";
import { processExternalResourceContent, runWorker } from "./worker";

const connectionString = process.env.TEST_DATABASE_URL;
const describeIntegration = connectionString ? describe : describe.skip;
const PREFIX = "worker-content-test/";

function createIntegrationDb() {
  expect(process.env.TEST_DATABASE_ADMIN_URL).toBeDefined();
  expect(new URL(connectionString!).pathname).toMatch(/^\/devscope_test_[a-f0-9]{12}$/);
  return createDb(connectionString);
}

describeIntegration("external content stale takeover on PostgreSQL", () => {
  let db: schema.Db;
  beforeAll(() => { db = createIntegrationDb(); });
  let userId: number;

  beforeEach(async () => {
    const [user] = await db.insert(schema.users).values({ email: `${PREFIX}${Date.now()}@test.invalid`, name: "worker content" }).returning({ id: schema.users.id });
    userId = user.id;
  });

  afterAll(async () => {
    await db.delete(schema.jobs).where(eq(schema.jobs.ownerUserId, userId));
    await db.delete(schema.externalResources).where(like(schema.externalResources.url, `https://example.com/${PREFIX}%`));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await closeDb();
  });

  it("A 失租约后 B 接管完成，A 迟到写回被拒绝且只保留一份正文", async () => {
    const [resource] = await db.insert(schema.externalResources).values({
      userId,
      resourceType: "article",
      url: `https://example.com/${PREFIX}${Date.now()}`,
      canonicalUrl: `https://example.com/${PREFIX}${Date.now()}`,
      title: "worker content",
      ingestionMode: "content",
    }).returning();
    await db.insert(schema.externalResourceSaves).values({ userId, resourceId: resource.id });
    const now = new Date();
    const [jobA] = await db.insert(schema.jobs).values({
      ownerUserId: userId, principalKind: "user", principalKey: schema.userJobPrincipalKey(userId), source: "manual",
      type: "external-resource.content", idempotencyKey: `${PREFIX}a`, payload: { resourceId: resource.id },
      status: "running", leaseOwner: "worker-a", leaseExpiresAt: new Date(now.getTime() + 60_000),
    }).returning();
    const lateFailure = async () => {
      await db.update(schema.jobs).set({ leaseExpiresAt: new Date(now.getTime() - 1_000) }).where(eq(schema.jobs.id, jobA.id));
      return { status: "failure" as const, errorKind: "transient_failure" as const, error: "late" };
    };
    await expect(processExternalResourceContent(db, userId, jobA.id, "worker-a", resource.id, lateFailure, () => now, 1)).rejects.toThrow(/claim 已失效|租约/);

    await db.update(schema.externalResources).set({ contentProcessingStartedAt: new Date(now.getTime() - 60_000) }).where(eq(schema.externalResources.id, resource.id));
    const [jobB] = await db.insert(schema.jobs).values({
      ownerUserId: userId, principalKind: "user", principalKey: schema.userJobPrincipalKey(userId), source: "manual",
      type: "external-resource.content", idempotencyKey: `${PREFIX}b`, payload: { resourceId: resource.id },
      status: "running", leaseOwner: "worker-b", leaseExpiresAt: new Date(now.getTime() + 60_000),
    }).returning();
    const success = async () => ({ status: "success" as const, contentType: "html" as const, text: "B body", bytes: 6, finalUrl: resource.url, title: "worker content" });
    await expect(processExternalResourceContent(db, userId, jobB.id, "worker-b", resource.id, success, () => now, 1)).resolves.toMatchObject({ status: "completed" });

    await expect(processExternalResourceContent(db, userId, jobA.id, "worker-a", resource.id, success, () => now, 1)).rejects.toThrow(/租约/);
    expect(await db.select().from(schema.externalResourceContents).where(eq(schema.externalResourceContents.resourceId, resource.id))).toHaveLength(1);
    const [stored] = await db.select().from(schema.externalResourceContents).where(eq(schema.externalResourceContents.resourceId, resource.id));
    expect(stored.contentText).toBe("B body");
  });
});


describeIntegration("Worker principals and GitHub credentials on PostgreSQL 16", () => {
  let db: schema.Db;
  let owner: number;
  let otherUser: number;
  const now = () => new Date("2026-12-04T00:00:00.000Z");
  const encryptionKey = Buffer.alloc(32, 17);
  const payload = schema.createGithubDiscoveryJobPayload(now());
  const candidate: schema.GitHubSearchRepo = {
    githubRepoId: "330001",
    fullName: "slice3b/radar",
    owner: "slice3b",
    name: "radar",
    url: "https://github.com/slice3b/radar",
    description: null,
    language: "TypeScript",
    stars: 20,
    forks: 2,
    openIssues: 1,
    topics: ["test"],
    createdAt: now(),
    updatedAt: now(),
    pushedAt: now(),
  };
  const searchRepositories = vi.fn().mockResolvedValue([candidate]);

  beforeAll(async () => {
    db = createIntegrationDb();
    const version = await db.execute(sql`select current_setting('server_version_num') as version`);
    expect(Math.floor(Number(version.rows[0].version) / 10000)).toBe(16);
  });

  beforeEach(async () => {
    searchRepositories.mockClear();
    vi.stubEnv("GITHUB_TOKEN", "synthetic-shared-token");
    const [a, b] = await db.insert(schema.users).values([
      { email: "slice3b-worker-a@example.invalid" },
      { email: "slice3b-worker-b@example.invalid" },
    ]).returning({ id: schema.users.id });
    owner = a.id;
    otherUser = b.id;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(schema.jobs).where(like(schema.jobs.idempotencyKey, "slice3b-worker:%"));
    await db.delete(schema.githubDiscoverySnapshots).where(like(schema.githubDiscoverySnapshots.query, "%slice3b-worker%"));
    await db.delete(schema.radarCandidates).where(eq(schema.radarCandidates.userId, owner));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.delete(schema.users).where(eq(schema.users.id, otherUser));
  });
  afterAll(async () => { await closeDb(); });

  async function runDiscovery(scheduled = false) {
    const job = await schema.enqueueJob(db, {
      ...(scheduled
        ? { principalKind: "system" as const, principalKey: schema.SYSTEM_SCHEDULER_PRINCIPAL_KEY, source: "scheduled" as const }
        : { userId: owner }),
      type: scheduled ? schema.GITHUB_DISCOVERY_SCHEDULED_JOB : schema.GITHUB_DISCOVERY_JOB,
      idempotencyKey: `slice3b-worker:${scheduled ? "scheduled" : "manual"}`,
      payload: { ...payload, query: payload.query + " slice3b-worker" },
      availableAt: now(),
    });
    let polls = 0;
    await runWorker(db, {
      workerId: "slice3b-worker",
      credentialEncryptionKey: encryptionKey,
      allowEnvGitHubFallback: false,
    }, () => polls++ > 0, {
      now,
      searchRepositories,
      resolveSystemGitHubToken: () => "synthetic-system-token",
    });
    const [processed] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    return processed;
  }

  async function saveCredential(expiresAt?: Date) {
    await schema.upsertGitHubCredential(db, {
      userId: owner, providerSubject: "330007", accessToken: "synthetic-owner-token",
      encryptionKey, now: now(), expiresAt,
    });
  }

  it("writes only shared discovery for system:scheduler and prunes old snapshots", async () => {
    await schema.saveSharedGitHubDiscoverySnapshot(db, {
      source: "github_search", query: "slice3b-worker-old", snapshotDate: "2026-01-01",
      fetchedAt: new Date("2026-01-01T00:00:00.000Z"), entries: [{
        rank: 1, fullName: candidate.fullName, name: candidate.name, owner: candidate.owner, url: candidate.url,
      }],
    });
    expect(await runDiscovery(true)).toMatchObject({ status: "succeeded", ownerUserId: null, principalKey: "system:scheduler" });
    expect(searchRepositories).toHaveBeenCalledWith(expect.stringContaining("is:public"),
      expect.anything(), { token: "synthetic-system-token", allowEnvFallback: false });
    const snapshots = await db.select().from(schema.githubDiscoverySnapshots);
    expect(snapshots).toMatchObject([{ snapshotDate: "2026-12-04", entryCount: 1 }]);
    expect(await db.select().from(schema.githubDiscoveryEntries)).toMatchObject([
      { snapshotId: snapshots[0].id, fullName: candidate.fullName, rank: 1 },
    ]);
    expect(await db.select().from(schema.radarCandidates)).toEqual([]);
  });

  it("decrypts the user's credential and writes candidates owned only by that user", async () => {
    await saveCredential();
    expect(await runDiscovery()).toMatchObject({ status: "succeeded", ownerUserId: owner });
    expect(searchRepositories).toHaveBeenCalledWith(expect.any(String), expect.anything(),
      { token: "synthetic-owner-token", allowEnvFallback: false });
    expect(await db.select().from(schema.radarCandidates)).toMatchObject([
      { userId: owner, fullName: candidate.fullName },
    ]);
    expect(await db.select().from(schema.githubDiscoverySnapshots)).toEqual([]);
  });

  it.each(["missing", "revoked", "expired"] as const)("blocks %s credentials without shared-token fallback", async (state) => {
    if (state !== "missing") await saveCredential(state === "expired" ? now() : undefined);
    if (state === "revoked") await schema.revokeUserGitHubCredential(db, owner, now());
    expect(await runDiscovery()).toMatchObject({
      status: "blocked_auth", attempt: 1, leaseOwner: null, lastError: "GitHub credential required",
    });
    expect(searchRepositories).not.toHaveBeenCalled();
    expect(await db.select().from(schema.radarCandidates)).toEqual([]);
  });

  it.each(["missing", "revoked", "active"] as const)("health analysis uses only the job owner's active credential (%s)", async (state) => {
    if (state !== "missing") await saveCredential();
    if (state === "revoked") await schema.revokeUserGitHubCredential(db, owner, now());
    await schema.upsertGitHubCredential(db, {
      userId: otherUser, providerSubject: "330008", accessToken: "synthetic-other-token",
      encryptionKey, now: now(),
    });
    const repoFullName = "slice3b/health";
    const executionId = "550e8400-e29b-41d4-a716-446655440000";
    const job = await schema.enqueueJob(db, {
      userId: owner, type: schema.HEALTH_ANALYSIS_JOB, idempotencyKey: "slice3b-worker:health",
      payload: { executionId, repoFullName }, availableAt: now(),
    });
    const runHealthAnalysis = vi.fn().mockResolvedValue({
      executionId, report: { reportId: "synthetic-health-report" }, reportPath: "",
    });
    let polls = 0;
    await runWorker(db, {
      workerId: "slice3b-worker", credentialEncryptionKey: encryptionKey, allowEnvGitHubFallback: false,
    }, () => polls++ > 0, { now, runHealthAnalysis });

    const [processed] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    if (state === "active") {
      expect(processed).toMatchObject({ status: "succeeded", result: { executionId, reportId: "synthetic-health-report" } });
      expect(runHealthAnalysis).toHaveBeenCalledExactlyOnceWith(
        db, owner, { repos: [repoFullName], analysisType: "health_report" }, {},
        { executionId, resumeExecution: true, githubToken: "synthetic-owner-token",
          allowEnvGitHubFallback: false, allowedRepos: [repoFullName], publicOnly: true },
      );
    } else {
      expect(runHealthAnalysis).not.toHaveBeenCalled();
      expect(processed).toMatchObject({
        status: "blocked_auth", attempt: 1, leaseOwner: null,
        lastError: "缺少有效的用户 GitHub 凭据，请重新登录后重试",
      });
    }
  });

  it("cancels an inactive user's job before external calls", async () => {
    await saveCredential();
    await db.update(schema.users).set({ accountStatus: "disabled" }).where(eq(schema.users.id, owner));
    expect(await runDiscovery()).toMatchObject({ status: "cancelled", attempt: 1, leaseOwner: null });
    expect(searchRepositories).not.toHaveBeenCalled();
  });
});
