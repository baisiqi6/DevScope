import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { readFileSync } from "node:fs";
import {
  deriveTestDatabaseName,
  resolveIntegrationGate,
} from "./test-integration/guard";
import {
  applyMigrationRange,
  dropIntegrationDatabase,
  listMigrationFiles,
  verifyMigrationJournal,
} from "./test-integration/runner";

// ============================================================================
// Migration matrix：真实迁移、0004 era baseline 升级、journal drift 检测
// ============================================================================

const connectionString = process.env.TEST_DATABASE_URL;
const describeIntegration = connectionString ? describe : describe.skip;

const T0 = new Date("2026-01-01T00:00:00.000Z");
const T1 = new Date("2026-02-01T00:00:00.000Z");

describeIntegration("migration matrix on PostgreSQL", () => {
  // 共享库（globalSetup 已从 0000 迁移到最新）
  const pool = new pg.Pool({ connectionString, max: 4 });

  // 用 admin 入口（globalSetup 注入）为各历史基线派生独立库。
  const matrixNames: string[] = [];
  const gate = resolveIntegrationGate({
    TEST_DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL,
    TEST_DATABASE_DESTRUCTIVE: process.env.TEST_DATABASE_DESTRUCTIVE,
    NODE_ENV: process.env.NODE_ENV,
  });

  async function createMatrixDatabase() {
    if (gate.status !== "ok") throw new Error(`migration matrix 需要 ok 的隔离门禁（${gate.status}）`);
    const matrixName = deriveTestDatabaseName();
    const admin = new pg.Client({ connectionString: gate.adminUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${matrixName}"`);
      matrixNames.push(matrixName);
    } finally {
      await admin.end();
    }
    return gate.testDatabaseUrl.replace(/\/[^/]+$/, `/${matrixName}`);
  }

  afterAll(async () => {
    await pool.end();
    if (gate.status === "ok") {
      await Promise.all(matrixNames.map((name) => dropIntegrationDatabase(gate, name)));
    }
  });

  it("空库从 0000 迁移到最新：pgvector extension、journal 与关键表就位", async () => {
    const extensions = await pool.query<{ extname: string }>(
      "select extname from pg_extension",
    );
    expect(extensions.rows.map((r) => r.extname)).toContain("vector");

    const tables = await pool.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public'",
    );
    const names = tables.rows.map((r) => r.tablename);
    for (const expected of [
      "jobs",
      "github_credentials",
      "github_discovery_snapshots",
      "github_discovery_entries",
      "repositories",
      "package_repo_mappings",
      "github_repo_name_canonicalizations",
      "repository_technology_stacks",
      "technology_stacks",
      "repo_relationships",
      "releases",
      "radar_candidates",
      "external_resource_contents",
      "invitations",
      "auth_identities",
      "sessions",
      "oauth_states",
      "personal_access_tokens",
      "audit_events",
    ]) {
      expect(names).toContain(expected);
    }

    const userColumns = await pool.query(`
      select column_name, is_nullable, udt_name
      from information_schema.columns
      where table_schema = 'public' and table_name = 'users'
        and column_name in ('email', 'role', 'account_status')
    `);
    expect(userColumns.rows).toEqual(expect.arrayContaining([
      { column_name: "email", is_nullable: "YES", udt_name: "text" },
      { column_name: "role", is_nullable: "NO", udt_name: "user_role" },
      { column_name: "account_status", is_nullable: "NO", udt_name: "user_account_status" },
    ]));

    // journal 与本地迁移文件逐条一致（checksum/order drift 为零）
    const drift = await verifyMigrationJournal(connectionString!);
    expect(drift).toEqual([]);
    const journalRows = await pool.query("select count(*)::int as n from drizzle.__drizzle_migrations");
    expect(journalRows.rows[0].n).toBe(listMigrationFiles().length);
  });

  it("0019 → 0020 preserves legacy repositories, enforces constraints and supports rollback", async () => {
    const matrixUrl = await createMatrixDatabase();
    await applyMigrationRange(matrixUrl, 0, 19);
    const client = new pg.Client({ connectionString: matrixUrl });
    await client.connect();
    try {
      await client.query(`
        INSERT INTO repositories (full_name, name, owner, url, open_issues)
        VALUES ('matrix/legacy', 'legacy', 'matrix', 'https://github.test/matrix/legacy', 9)
      `);
      expect(await applyMigrationRange(matrixUrl, 20, 20)).toEqual([expect.stringMatching(/^0020_/)]);
      const { rows } = await client.query(`
        SELECT open_issues, open_issue_count, open_pr_count, recent_merged_pr_count,
          recent_external_merged_pr_count, latest_merged_pr_at, ai_policy_files, ai_policy_excerpts,
          contribution_signals_fetched_at FROM repositories WHERE full_name = 'matrix/legacy'
      `);
      expect(rows).toEqual([{
        open_issues: 9, open_issue_count: null, open_pr_count: null, recent_merged_pr_count: null,
        recent_external_merged_pr_count: null, latest_merged_pr_at: null, ai_policy_files: null,
        ai_policy_excerpts: null, contribution_signals_fetched_at: null,
      }]);

      for (const [assignment, constraint] of [
        ["open_issue_count = -1", "open_issue_count_nonneg"],
        ["open_pr_count = -1", "open_pr_count_nonneg"],
        ["recent_merged_pr_count = -1", "recent_merged_pr_count_nonneg"],
        ["recent_external_merged_pr_count = -1", "recent_external_merged_pr_count_valid"],
        ["recent_merged_pr_count = 1, recent_external_merged_pr_count = 2", "recent_external_merged_pr_count_valid"],
        ["ai_policy_files = to_jsonb(array_fill('AGENTS.md'::text, ARRAY[17]))", "ai_policy_files_shape"],
        ["ai_policy_excerpts = to_jsonb(array_fill('excerpt'::text, ARRAY[9]))", "ai_policy_excerpts_shape"],
        ["ai_policy_excerpts = jsonb_build_array(repeat('规', 1400))", "ai_policy_excerpts_shape"],
      ]) {
        await expect(client.query(`UPDATE repositories SET ${assignment} WHERE full_name = 'matrix/legacy'`))
          .rejects.toMatchObject({ code: "23514", constraint: "repositories_" + constraint });
      }
      await client.query(`
        UPDATE repositories SET open_issue_count = 2, open_pr_count = 1, recent_merged_pr_count = 0,
          recent_external_merged_pr_count = 0, ai_policy_files = '[]', ai_policy_excerpts = '[]'
        WHERE full_name = 'matrix/legacy'
      `);
      const rollback = readFileSync(new URL("../drizzle/rollback/0020_contribution_signals.sql", import.meta.url), "utf8");
      await client.query(rollback);
      const restored = await client.query("SELECT * FROM repositories WHERE full_name = 'matrix/legacy'");
      expect(restored.rows).toHaveLength(1);
      expect(restored.rows[0].open_issues).toBe(9);
      for (const key of Object.keys(rows[0]).filter((key) => key !== "open_issues")) {
        expect(restored.rows[0]).not.toHaveProperty(key);
      }
      const rolledBackJournal = await client.query(
        "SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797996362195",
      );
      expect(rolledBackJournal.rows).toEqual([]);
      expect(await applyMigrationRange(matrixUrl, 20, 20)).toEqual([expect.stringMatching(/^0020_/)]);
      expect(await verifyMigrationJournal(matrixUrl)).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("drift 校验：篡改库内 hash 或多余 journal 行都能检出", async () => {
    const client = await pool.connect();
    const [first] = listMigrationFiles();
    try {
      try {
        await client.query("update drizzle.__drizzle_migrations set hash = 'tampered' where id = 1");
        const drift = await verifyMigrationJournal(connectionString!);
        expect(drift.some((d) => d.kind === "hash")).toBe(true);
      } finally {
        // 无论断言成败都还原，避免把篡改状态留给本 run 剩余用例
        await client.query("update drizzle.__drizzle_migrations set hash = $1 where id = 1", [first.hash]);
      }
      expect(await verifyMigrationJournal(connectionString!)).toEqual([]);

      // 多余行 → count drift（同样在 finally 中清理）
      try {
        await client.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ('extra', 999)");
        const drift = await verifyMigrationJournal(connectionString!);
        expect(drift.some((d) => d.kind === "count")).toBe(true);
      } finally {
        await client.query("delete from drizzle.__drizzle_migrations where hash = 'extra'");
      }
      expect(await verifyMigrationJournal(connectionString!)).toEqual([]);
    } finally {
      client.release();
    }
  });

  it("0016 单用户基线升级到 0017：保留原用户并允许多个无邮箱账号", async () => {
    const matrixUrl = await createMatrixDatabase();
    await applyMigrationRange(matrixUrl, 0, 16);
    const client = new pg.Client({ connectionString: matrixUrl });
    await client.connect();
    try {
      await client.query("insert into users (email, name) values ('default@devscope.local', 'legacy')");
      const before = await client.query("select id, email, name, created_at, updated_at from users");
      expect(before.rows).toHaveLength(1);
      expect(before.rows[0]).toMatchObject({ email: "default@devscope.local" });

      expect(await applyMigrationRange(matrixUrl, 17, 17)).toEqual([expect.stringMatching(/^0017_/)]);
      const after = await client.query(`
        select id, email, name, created_at, updated_at, role, account_status from users
      `);
      expect(after.rows).toEqual([{ ...before.rows[0], role: "member", account_status: "active" }]);

      const emailLess = await client.query(`
        insert into users (name) values ('oauth-only A'), ('oauth-only B')
        returning email, role, account_status
      `);
      expect(emailLess.rows).toEqual([
        { email: null, role: "member", account_status: "active" },
        { email: null, role: "member", account_status: "active" },
      ]);
      await expect(client.query("insert into users (email) values ('default@devscope.local')"))
        .rejects.toMatchObject({ code: "23505", constraint: "users_email_unique" });
      await expect(client.query(`
        insert into invitations (token_hash, expires_at, consumed_at)
        values ('unbound-invite-hash', now(), now())
      `)).rejects.toMatchObject({ code: "23514", constraint: "invitations_consumed_requires_binding" });
      await applyMigrationRange(matrixUrl, 18, listMigrationFiles().at(-1)!.index);
      expect(await verifyMigrationJournal(matrixUrl)).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("0017 升级到 0018：保留现有认证数据并约束 PAT", async () => {
    const matrixUrl = await createMatrixDatabase();
    await applyMigrationRange(matrixUrl, 0, 17);
    const client = new pg.Client({ connectionString: matrixUrl });
    await client.connect();
    try {
      const { rows: [user] } = await client.query<{ id: number }>(
        "insert into users (email, name) values ('legacy@devscope.local', 'legacy') returning id",
      );
      await client.query(`
        insert into auth_identities (user_id, provider, provider_subject) values ($1, 'github', '1234')
      `, [user.id]);
      await client.query(`
        insert into sessions (user_id, session_token_hash, csrf_token_hash, expires_at, idle_expires_at)
        values ($1, 'existing-session-hash', 'existing-csrf-hash', $2, $2)
      `, [user.id, T1]);
      await client.query(`
        insert into invitations (created_by_user_id, token_hash, expires_at)
        values ($1, 'existing-invite-hash', $2)
      `, [user.id, T1]);
      const readAuthData = async () => {
        const { rows } = await client.query(`
          select
            (select to_jsonb(u) from users u where u.id = $1) as account,
            (select to_jsonb(i) from auth_identities i where i.user_id = $1) as identity,
            (select to_jsonb(s) from sessions s where s.user_id = $1) as session,
            (select to_jsonb(i) from invitations i where i.created_by_user_id = $1) as invitation
        `, [user.id]);
        return rows;
      };
      const before = await readAuthData();

      expect(await applyMigrationRange(matrixUrl, 18, 18)).toEqual([expect.stringMatching(/^0018_/)]);
      expect(await readAuthData()).toEqual(before);

      const insertPat = (prefix: string, label: string, expiresAt: Date) => client.query(`
        insert into personal_access_tokens (user_id, token_hash, token_prefix, label, created_at, expires_at)
        values ($1, 'synthetic-pat-hash', $2, $3, $4, $5)
        returning id, scope, token_prefix
      `, [user.id, prefix, label, T0, expiresAt]);
      await expect(insertPat("dsk_Ab-0_123", "Valid", T0))
        .rejects.toMatchObject({ code: "23514", constraint: "personal_access_tokens_expires_after_created" });
      await expect(insertPat("dsk_Ab-0_123", "   ", T1))
        .rejects.toMatchObject({ code: "23514", constraint: "personal_access_tokens_label_nonempty" });
      for (const prefix of ["bad_Ab-0_123", "dsk_short"]) {
        await expect(insertPat(prefix, "Valid", T1))
          .rejects.toMatchObject({ code: "23514", constraint: "personal_access_tokens_prefix_format" });
      }

      const { rows: [pat] } = await insertPat("dsk_Ab-0_123", "Valid", T1);
      expect(pat).toMatchObject({ scope: "read", token_prefix: "dsk_Ab-0_123" });
      const { rows: [audit] } = await client.query(`
        insert into audit_events (actor_user_id, actor_kind, action, outcome, target_type, target_id)
        values ($1, 'user', 'pat.create', 'success', 'pat', $2)
        returning actor_user_id, metadata
      `, [user.id, String(pat.id)]);
      expect(audit).toEqual({ actor_user_id: user.id, metadata: {} });
      await applyMigrationRange(matrixUrl, 19, listMigrationFiles().at(-1)!.index);
      expect(await verifyMigrationJournal(matrixUrl)).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("0018 升级到 0019：保留旧任务并约束主体、凭据和共享快照", async () => {
    const matrixUrl = await createMatrixDatabase();
    await applyMigrationRange(matrixUrl, 0, 18);
    const client = new pg.Client({ connectionString: matrixUrl });
    await client.connect();
    try {
      const { rows: [user] } = await client.query("insert into users (name) values ('legacy job owner') returning id");
      const { rows: [credentialOwner] } = await client.query("insert into users (name) values ('credential owner') returning id");
      const { rows: [legacyJob] } = await client.query(`
        insert into jobs (user_id, type, idempotency_key, payload, result, status, attempt)
        values ($1, 'example', 'old-key', '{"legacy":true}', '{"saved":true}', 'succeeded', 1)
        returning id, payload, result, status, attempt
      `, [user.id]);

      expect(await applyMigrationRange(matrixUrl, 19, 19)).toEqual([expect.stringMatching(/^0019_/)]);
      const { rows: [migrated] } = await client.query(`
        select id, payload, result, status, attempt, owner_user_id, principal_kind, principal_key, source
        from jobs where id = $1
      `, [legacyJob.id]);
      expect(migrated).toEqual({
        ...legacyJob, owner_user_id: user.id, principal_kind: "user", principal_key: `user:${user.id}`, source: "manual",
      });

      const insertJob = (owner: number | null, kind: string, key: string, type = "example") => client.query(`
        insert into jobs (owner_user_id, principal_kind, principal_key, type, idempotency_key, payload, source, status)
        values ($1, $2, $3, $4, 'old-key', '{}', 'scheduled', 'blocked_auth')
        returning owner_user_id, principal_kind, principal_key, source, status
      `, [owner, kind, key, type]);
      const { rows: [systemJob] } = await insertJob(null, "system", "system:scheduler");
      expect(systemJob).toEqual({
        owner_user_id: null, principal_kind: "system", principal_key: "system:scheduler",
        source: "scheduled", status: "blocked_auth",
      });
      for (const [owner, kind, key] of [
        [null, "user", `user:${user.id}`],
        [user.id, "system", "system:scheduler"],
        [user.id, "user", `user:${user.id + 1}`],
        [null, "system", "user:1"],
        [null, "system", "system:"],
      ] as const) {
        await expect(insertJob(owner, kind, key))
          .rejects.toMatchObject({ code: "23514", constraint: "jobs_principal_owner_consistency" });
      }
      await expect(insertJob(user.id, "user", `user:${user.id}`))
        .rejects.toMatchObject({ code: "23505", constraint: "jobs_principal_type_idempotency_key_unique" });
      await expect(insertJob(user.id, "user", `user:${user.id}`, "other-type")).resolves.toMatchObject({ rowCount: 1 });

      const insertCredential = (token: string) => client.query(`
        insert into github_credentials (user_id, provider_subject, encrypted_access_token)
        values ($1, 'fixture', $2)
      `, [credentialOwner.id, token]);
      await expect(insertCredential("  "))
        .rejects.toMatchObject({ code: "23514", constraint: "github_credentials_token_nonempty" });
      await insertCredential("fixture-ciphertext");
      await expect(insertCredential("other-ciphertext"))
        .rejects.toMatchObject({ code: "23505", constraint: "github_credentials_user_id_unique" });
      await client.query("delete from users where id = $1", [credentialOwner.id]);
      expect((await client.query("select id from github_credentials where user_id = $1", [credentialOwner.id])).rows).toEqual([]);

      const insertSnapshot = () => client.query(`
        insert into github_discovery_snapshots (source, snapshot_date, query_fingerprint, query, fetched_at, entry_count)
        values ('github_search', '2026-12-04', 'fixture-fingerprint', 'stars:>=10', $1, 1) returning id
      `, [T0]);
      const { rows: [snapshot] } = await insertSnapshot();
      await expect(insertSnapshot())
        .rejects.toMatchObject({ code: "23505", constraint: "github_discovery_snapshots_source_date_fingerprint_unique" });

      const insertEntry = (rank: number, name: string) => client.query(`
        insert into github_discovery_entries (snapshot_id, rank, full_name, name, owner, url)
        values ($1, $2, 'owner/' || $3, $3, 'owner', 'https://github.com/owner/' || $3)
      `, [snapshot.id, rank, name]);
      await insertEntry(1, "repo");
      await expect(insertEntry(1, "other"))
        .rejects.toMatchObject({ code: "23505", constraint: "github_discovery_entries_snapshot_rank_unique" });
      await expect(insertEntry(2, "repo"))
        .rejects.toMatchObject({ code: "23505", constraint: "github_discovery_entries_snapshot_repo_unique" });
      await client.query("delete from github_discovery_snapshots where id = $1", [snapshot.id]);
      expect((await client.query("select id from github_discovery_entries where snapshot_id = $1", [snapshot.id])).rows).toEqual([]);
      await applyMigrationRange(matrixUrl, 20, listMigrationFiles().at(-1)!.index);
      expect(await verifyMigrationJournal(matrixUrl)).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("0004 era baseline 升级到最新：dedupe、userId 回填、bigint、radar 合并、deps 回填", async () => {
    const matrixUrl = await createMatrixDatabase();
    const client = new pg.Client({ connectionString: matrixUrl });
    await client.connect();
    try {
      // 1) 应用到 0003（0004 之前的形态：允许重复 watch、边无 user_id、release id 仍为 int4）
      await applyMigrationRange(matrixUrl, 0, 3);

      await client.query(`
        insert into users (email, name) values ('era@devscope.local', 'era user');
      `);
      const { rows: userRows } = await client.query<{ id: number }>("select id from users limit 1");
      const userId = userRows[0].id;

      await client.query(`
        insert into repositories (full_name, name, owner, url, created_at, updated_at)
        values
          ('old/a', 'a', 'old', 'https://github.test/old/a', $1, $1),
          ('old/b', 'b', 'old', 'https://github.test/old/b', $1, $1)
      `, [T0]);
      const { rows: repoRows } = await client.query<{ id: number; full_name: string }>(
        "select id, full_name from repositories order by id",
      );
      const repoA = repoRows.find((r) => r.full_name === "old/a")!;
      const repoB = repoRows.find((r) => r.full_name === "old/b")!;

      // 重复 (user, repo) 的历史 watch 行：updated_at 较新者保留其 notes
      await client.query(`
        insert into user_watched_repositories (user_id, repo_id, repo_full_name, notes, created_at, updated_at)
        values
          ($1, $2, 'old/a', 'stale-note', $3, $3),
          ($1, $2, 'old/a', 'kept-note', $4, $4),
          ($1, $5, 'old/b', null, $3, $3)
      `, [userId, repoA.id, T0, T1, repoB.id]);

      // 全局时代的边（无 user_id）
      await client.query(`
        insert into repo_relationships (source_repo_id, target_repo_id, edge_type, score, created_at, updated_at)
        values ($1, $2, 'dependency', null, $3, $3)
      `, [repoA.id, repoB.id, T0]);

      // 0006 之前 releases.id 是 int4：放一个接近上限的行
      await client.query(`
        insert into releases (id, repo_id, tag_name, name, author, created_at, url, html_url, assets)
        values (2147483000, $1, 'v1', 'era release', 'era', $2, 'https://github.test/r', 'https://github.test/r', '[]'::jsonb)
      `, [repoA.id, T0]);

      // 0007 之前 radar_candidates 允许同 github_repo_id 重复：
      // shortlisted 行 last_seen 最新（成为 keeper），discovered 行被合并
      await client.query(`
        insert into radar_candidates
          (user_id, github_repo_id, full_name, name, owner, url, stars, forks, open_issues, status, source, deterministic_score, evidence, first_seen_at, last_seen_at, created_at, updated_at)
        values
          ($1, '555001', 'old/rename-a', 'rename-a', 'old', 'https://github.test/a', 1, 0, 0, 'discovered', 'github_search', 1.0, '{}'::jsonb, $2, $2, $2, $2),
          ($1, '555001', 'new/rename-b', 'rename-b', 'new', 'https://github.test/b', 2, 0, 0, 'shortlisted', 'github_search', 2.0, '{}'::jsonb, $2, $3, $2, $3)
      `, [userId, T0, T1]);

      // 0009 之前 package_repo_mappings 无状态列：null 与非空并存
      await client.query(`
        insert into package_repo_mappings (system, package_name, package_version, source_repo, fetched_at)
        values
          ('npm', 'era-known', '1.0.0', 'some/repo', $1),
          ('npm', 'era-null', '1.0.0', null, $1)
      `, [T0]);

      // 2) 从 0004（dedupe/回填）续迁到最新
      await applyMigrationRange(matrixUrl, 4, Number.MAX_SAFE_INTEGER);

      // 3) 断言：watch 去重保留最新 notes；userId 边回填
      const watches = await client.query(
        "select repo_id, notes from user_watched_repositories where user_id = $1 order by repo_id",
        [userId],
      );
      expect(watches.rows).toHaveLength(2);
      const watchA = watches.rows.find((r: { repo_id: number }) => r.repo_id === repoA.id);
      expect(watchA?.notes).toBe("kept-note");

      const edges = await client.query(
        "select user_id from repo_relationships where source_repo_id = $1",
        [repoA.id],
      );
      expect(edges.rows[0].user_id).toBe(userId);

      // 4) 0006：老 id 保留，且可以插入超过 int4 上限的新 release
      const oldRelease = await client.query("select id from releases where id = 2147483000");
      expect(oldRelease.rows).toHaveLength(1);
      await client.query(`
        insert into releases (id, repo_id, tag_name, name, author, created_at, url, html_url, assets)
        values (2147483648, $1, 'v-big', 'big', 'era', $2, 'https://github.test/b', 'https://github.test/b', '[]'::jsonb)
      `, [repoA.id, T0]);
      const bigRelease = await client.query("select id::text from releases where id = 2147483648");
      expect(bigRelease.rows[0].id).toBe("2147483648");

      // 5) 0007：radar 同 ID 合并为 keeper（accepted 状态 + merge 证据 + 唯一索引）
      const merged = await client.query<{ full_name: string; status: string; evidence: { repositoryIdentityMerge?: { mergedFullNames?: string[] } } }>(
        "select full_name, status, evidence from radar_candidates where github_repo_id = '555001'",
      );
      expect(merged.rows).toHaveLength(1);
      expect(merged.rows[0].status).toBe("shortlisted");
      expect(merged.rows[0].evidence.repositoryIdentityMerge?.mergedFullNames).toContain("old/rename-a");
      await expect(client.query(`
        insert into radar_candidates
          (user_id, github_repo_id, full_name, name, owner, url, stars, forks, open_issues, status, source, deterministic_score, evidence, first_seen_at, last_seen_at, created_at, updated_at)
        values ($1, '555001', 'another/name', 'name', 'another', 'https://github.test/c', 1, 0, 0, 'discovered', 'github_search', 1.0, '{}'::jsonb, $2, $2, $2, $2)
      `, [userId, T0])).rejects.toThrow();

      // 6) 0009：null → error + 短退避；非空 → resolved + 30 天复查点
      const mappings = await client.query<{ package_name: string; resolution_status: string; retry_after: Date }>(
        "select package_name, resolution_status, retry_after from package_repo_mappings",
      );
      const known = mappings.rows.find((r) => r.package_name === "era-known")!;
      expect(known.resolution_status).toBe("resolved");
      expect(new Date(known.retry_after).getTime()).toBeGreaterThan(Date.now());
      const unknown = mappings.rows.find((r) => r.package_name === "era-null")!;
      expect(unknown.resolution_status).toBe("error");
      expect(new Date(unknown.retry_after).getTime()).toBeGreaterThan(Date.now());

      // 7) journal 与本地文件一致
      expect(await verifyMigrationJournal(matrixUrl)).toEqual([]);

      // 8) 0010 fresh 重放语义（implementation review P1-2 书面拍板）：
      //    无 cleanup receipt 时 DROP COLUMN 守卫 no-op——重放库保留 is_reference 列，
      //    但 receipt 表已就位；真实删列只由 cleanup 脚本执行
      const col = await client.query<{ n: number }>(`
        select count(*)::int as n from information_schema.columns
        where table_schema = 'public' and table_name = 'repositories' and column_name = 'is_reference'
      `);
      expect(col.rows[0].n).toBe(1);
      const receipts = await client.query<{ n: number }>(
        "select count(*)::int as n from technology_stack_cleanup_receipts",
      );
      expect(receipts.rows[0].n).toBe(0);
    } finally {
      await client.end();
    }
  });
});
