/**
 * @package @devscope/db
 * @description GitHubCollector 单元测试 (TDD)
 *
 * 测试 Octokit 采集功能：
 * - 获取仓库基础信息
 * - 获取 README 内容
 * - 获取 Issues
 * - 获取 Commits
 *
 * @module github.test
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  extractAiPolicySignals,
  GitHubCollector,
  GitHubCredentialRequiredError,
  PrivateRepositoryNotAllowedError,
  summarizeMergedPullRequests,
} from "./github";

// ============================================================================
// Mock Octokit
// ============================================================================

/**
 * Mock Octokit rest API
 */
const mockRest = {
  repos: {
    get: vi.fn(),
    getReadme: vi.fn(),
    getContent: vi.fn(),
    listCommits: vi.fn(),
    listReleases: vi.fn(),
    listTags: vi.fn(),
  },
  git: {
    getCommit: vi.fn(),
  },
  issues: {
    listForRepo: vi.fn(),
  },
  search: {
    repos: vi.fn(),
  },
};

/**
 * Mock Octokit 类
 */
const mockGraphql = vi.fn();

vi.mock("octokit", () => ({
  Octokit: class MockOctokit {
    rest = mockRest;
    graphql = mockGraphql;
  },
}));

// ============================================================================
// 测试套件
// ============================================================================

describe("contribution signal extraction", () => {
  it("excludes bots from merged PR counts and the latest merge time", () => {
    const older = "2026-01-01T00:00:00Z";
    const latest = "2026-01-15T00:00:00Z";
    expect(summarizeMergedPullRequests([
      null,
      { mergedAt: null },
      ...["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"].map((authorAssociation) => (
        { mergedAt: older, authorAssociation }
      )),
      { mergedAt: "invalid", isCrossRepository: true, author: null },
      ...["OWNER", "MEMBER", "COLLABORATOR"].map((authorAssociation) => (
        { mergedAt: older, authorAssociation, isCrossRepository: true }
      )),
      { mergedAt: "2026-01-31T00:00:00Z", authorAssociation: "NONE", author: { __typename: "Bot" } },
      { mergedAt: older, authorAssociation: "CONTRIBUTOR", author: { login: "build[BOT]" } },
      { mergedAt: latest, authorAssociation: "OTHER", isCrossRepository: false },
    ])).toEqual({ recentMergedPrCount: 9, recentExternalMergedPrCount: 5, latestMergedPrAt: new Date(latest) });
    expect(summarizeMergedPullRequests([{ mergedAt: "invalid" }]).latestMergedPrAt).toBeNull();
    expect(summarizeMergedPullRequests([]).recentMergedPrCount).toBe(0);
  });

  it("returns empty merged PR signals when the sample contains only bots", () => {
    const mergedAt = "2026-01-31T00:00:00Z";
    expect(summarizeMergedPullRequests([
      { mergedAt, authorAssociation: "NONE", author: { __typename: "Bot" } },
      { mergedAt, authorAssociation: "CONTRIBUTOR", author: { login: "build[BOT]" } },
    ])).toEqual({ recentMergedPrCount: 0, recentExternalMergedPrCount: 0, latestMergedPrAt: null });
  });

  it("retains detected Blob paths and extracts only appropriate redacted paragraphs", () => {
    const result = extractAiPolicySignals({
      agents: { byteSize: 20, isBinary: true, text: "binary policy" },
      githubAgents: { byteSize: 512 * 1024 + 1, text: "oversized policy" },
      aiPolicy: { __typename: "Blob", text: [
        "# Policy", "", "- <b>Review</b> [docs](https://test.invalid/?hidden=value)",
        "[![Badge](badge.png)](https://test.invalid) ![Picture](img.png)",
        "~~~sh", "omit this code", "~~~",
        "dev@example.org ghp_dummy github_pat_dummy gho_dummy sk-dummy dsk_dummy Bearer dummy.token",
        "https://test.invalid/p?trace=hidden#public\u0000",
      ].join("\r\n") },
      docsAiPolicy: { __typename: "Tree", text: "not a blob" },
      claude: { byteSize: 0, text: "  " },
      contributing: { byteSize: 60, text: "Discuss fixes.\n\n## Tools\nReview all AI-assisted patches.\n## Releases\nRelease checklist." },
      githubContributing: { byteSize: 38, text: "Git workflow.\n\n    \n请说明生成式工具的使用。" },
      docsContributing: { byteSize: 25, text: "Maintain the main branch." },
    });
    expect(result.aiPolicyFiles).toEqual([
      "AI_POLICY.md", "AGENTS.md", ".github/AGENTS.md", "CLAUDE.md",
      "CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md",
    ]);
    expect(result.aiPolicyExcerpts).toEqual([
      { path: "AI_POLICY.md", excerpt: "Policy Review docs [redacted-email] " + "[redacted-token] ".repeat(6) + "https://test.invalid/p#public" },
      { path: "CONTRIBUTING.md", excerpt: "Tools Review all AI-assisted patches." },
      { path: ".github/CONTRIBUTING.md", excerpt: "请说明生成式工具的使用。" },
    ]);
  });

  it("includes following body text when a CONTRIBUTING.md heading matches AI keywords", () => {
    const { aiPolicyExcerpts } = extractAiPolicySignals({
      contributing: {
        byteSize: 220,
        text: [
          "# Contributing",
          "",
          "## AI Policy",
          "",
          "Please have a look at our AI_POLICY.md before submitting pull requests.",
          "",
          "Autonomous agent PRs are not accepted.",
          "",
          "## Code Style",
          "",
          "Run gofmt before committing.",
        ].join("\n"),
      },
      githubContributing: {
        byteSize: 120,
        text: "## LLM Provider Integrations\n\n## Next Section\n\nUnrelated details.",
      },
    });
    expect(aiPolicyExcerpts).toEqual([
      {
        path: "CONTRIBUTING.md",
        excerpt: "AI Policy: Please have a look at our AI_POLICY.md before submitting pull requests. Autonomous agent PRs are not accepted.",
      },
      {
        path: ".github/CONTRIBUTING.md",
        excerpt: "LLM Provider Integrations",
      },
    ]);
  });

  it("clips to four bounded excerpts in priority order and allows longer AI_POLICY.md excerpts", () => {
    const longPolicy = `${"Using AI as tools for coding is welcome when reviewed carefully. ".repeat(4)}Do not use autonomous agents to open PRs or post issue comments.`;
    const { aiPolicyExcerpts: policyExcerpts } = extractAiPolicySignals({
      aiPolicy: { byteSize: longPolicy.length, text: longPolicy },
    });
    expect(policyExcerpts).toHaveLength(1);
    expect(policyExcerpts[0].excerpt).toContain("Do not use autonomous agents");
    expect(policyExcerpts[0].excerpt.length).toBeGreaterThan(240);
    expect(policyExcerpts[0].excerpt.length).toBeLessThanOrEqual(480);

    const asciiBlob = { byteSize: 4000, text: "Policy sentence. ".repeat(100) };
    const { aiPolicyExcerpts } = extractAiPolicySignals({
      aiPolicy: asciiBlob, githubAiPolicy: asciiBlob, docsAiPolicy: asciiBlob, agents: asciiBlob, claude: asciiBlob,
    });
    expect(aiPolicyExcerpts.map(({ path }) => path))
      .toEqual(["AI_POLICY.md", ".github/AI_POLICY.md", "docs/AI_POLICY.md", "AGENTS.md"]);
    for (const { path, excerpt } of aiPolicyExcerpts) {
      expect(excerpt.length).toBeLessThanOrEqual(path.endsWith("AI_POLICY.md") ? 480 : 240);
      expect(excerpt.endsWith("…")).toBe(true);
    }
    expect(Buffer.byteLength(JSON.stringify(aiPolicyExcerpts))).toBeLessThanOrEqual(3968);

    const utf8Blob = { byteSize: 4000, text: "规则🚀".repeat(500) };
    const { aiPolicyExcerpts: utf8Excerpts } = extractAiPolicySignals({
      aiPolicy: utf8Blob, githubAiPolicy: utf8Blob, docsAiPolicy: utf8Blob, agents: utf8Blob,
    });
    expect(utf8Excerpts.length).toBeGreaterThanOrEqual(3);
    expect(Buffer.byteLength(JSON.stringify(utf8Excerpts))).toBeLessThanOrEqual(3968);
  });
});

describe("GitHubCollector", () => {
  let collector: GitHubCollector;

  beforeEach(() => {
    vi.clearAllMocks();
    collector = new GitHubCollector("test-token");
  });

  it("uses one authenticated GraphQL query for counts, merged PRs and all ten HEAD lookups", async () => {
    mockGraphql.mockResolvedValueOnce({ repository: {
      isPrivate: false, issues: { totalCount: 2 }, pullRequests: { totalCount: 3 },
      mergedPullRequests: { nodes: [] }, agents: { byteSize: 20, text: "Review AI patches." },
    } });
    expect(collector.hasAuthToken()).toBe(true);
    await expect(collector.getContributionSignals("owner", "repo", { publicOnly: true })).resolves.toEqual({
      openIssueCount: 2, openPrCount: 3, recentMergedPrCount: 0, recentExternalMergedPrCount: 0,
      latestMergedPrAt: null, aiPolicyFiles: ["AGENTS.md"],
      aiPolicyExcerpts: [{ path: "AGENTS.md", excerpt: "Review AI patches." }], fetchedAt: expect.any(Date),
    });
    expect(mockGraphql).toHaveBeenCalledOnce();
    const [query, variables] = mockGraphql.mock.calls[0];
    expect(query).toContain("first: 20, states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }");
    expect(Array.from(query.matchAll(/expression: "HEAD:([^"]+)"/g), (match) => match[1])).toEqual([
      "AI_POLICY.md", ".github/AI_POLICY.md", "docs/AI_POLICY.md", "AGENTS.md", ".github/AGENTS.md",
      "CLAUDE.md", ".github/CLAUDE.md", "CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md",
    ]);
    expect(variables).toMatchObject({ owner: "owner", name: "repo", request: { retries: 0 } });
    expect(mockRest.repos.get).not.toHaveBeenCalled();
  });

  it.each([true, undefined])("rejects a repository with isPrivate=%s on public-only probes", async (isPrivate) => {
    mockGraphql.mockResolvedValueOnce({ repository: { isPrivate } });
    await expect(collector.getContributionSignals("owner", "repo", { publicOnly: true }))
      .rejects.toBeInstanceOf(PrivateRepositoryNotAllowedError);
  });

  it("reports a missing repository and preserves the disabled environment fallback", async () => {
    mockGraphql.mockResolvedValueOnce({ repository: null });
    await expect(collector.getContributionSignals("owner", "repo")).rejects.toThrow("no repository for owner/repo");
    vi.stubEnv("GITHUB_TOKEN", "test-env-token");
    try {
      expect(() => new GitHubCollector(undefined, { allowEnvFallback: false })).toThrow(GitHubCredentialRequiredError);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // ========================================================================
  // getRepository 测试
  // ========================================================================

  describe("getRepository", () => {
    it("应该成功获取仓库基础信息", async () => {
      // Arrange - Mock API 响应
      const mockRepoData = {
        id: 987654321,
        full_name: "owner/repo",
        name: "repo",
        owner: { login: "owner" },
        description: "A test repository",
        html_url: "https://github.com/owner/repo",
        stargazers_count: 1000,
        forks_count: 100,
        open_issues_count: 10,
        language: "TypeScript",
        license: { spdx_id: "MIT" },
        created_at: "2020-01-01T00:00:00Z",
        updated_at: "2024-01-01T00:00:00Z",
        pushed_at: "2024-01-02T00:00:00Z",
      };

      mockRest.repos.get.mockResolvedValue({ data: mockRepoData });

      // Act
      const result = await collector.getRepository("owner", "repo");

      // Assert
      expect(result.fullName).toBe("owner/repo");
      expect(result.githubRepositoryId).toBe("987654321");
      expect(result.name).toBe("repo");
      expect(result.owner).toBe("owner");
      expect(result.description).toBe("A test repository");
      expect(result.url).toBe("https://github.com/owner/repo");
      expect(result.stars).toBe(1000);
      expect(result.forks).toBe(100);
      expect(result.openIssues).toBe(10);
      expect(result.language).toBe("TypeScript");
      expect(result.license).toBe("MIT");
    });

    it("应该在仓库不存在时抛出错误", async () => {
      mockRest.repos.get.mockRejectedValue({ status: 404 });

      await expect(collector.getRepository("owner", "nonexistent")).rejects.toThrow();
    });
  });

  // ========================================================================
  // getReadme 测试
  // ========================================================================

  describe("getReadme", () => {
    it("应该成功获取 README 内容", async () => {
      const mockReadmeContent = "# Hello World";
      mockRest.repos.getReadme.mockResolvedValue({ data: mockReadmeContent as unknown as string });

      const result = await collector.getReadme("owner", "repo");

      expect(result).not.toBeNull();
      expect(result?.content).toBe("# Hello World");
      expect(result?.url).toBe("https://raw.githubusercontent.com/owner/repo/HEAD/README.md");
    });

    it("应该在 README 不存在时返回 null", async () => {
      mockRest.repos.getReadme.mockRejectedValue({ status: 404 });

      const result = await collector.getReadme("owner", "repo");

      expect(result).toBeNull();
    });
  });

  describe("getLicenseText", () => {
    it("LICENSE 不存在时回退到常见许可证文件，并保留未知文本", async () => {
      mockRest.repos.getContent
        .mockRejectedValueOnce({ status: 404 })
        .mockRejectedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ data: "custom terms" });

      await expect(collector.getLicenseText("owner", "repo")).resolves.toBe("custom terms");
      expect(mockRest.repos.getContent).toHaveBeenNthCalledWith(3, expect.objectContaining({ path: "LICENSE.txt" }));
    });
  });

  // ========================================================================
  // getIssues 测试
  // ========================================================================

  describe("getIssues", () => {
    it("应该成功获取 Issues 列表", async () => {
      const mockIssues = [
        {
          number: 1,
          title: "Bug: Fix error",
          state: "open",
          user: { login: "user1" },
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-02T00:00:00Z",
          comments: 5,
          labels: [{ name: "bug" }, { name: "priority" }],
          body: "This is a bug",
          pull_request: undefined,
        },
        {
          number: 2,
          title: "Feature: Add new feature",
          state: "open",
          user: { login: "user2" },
          created_at: "2024-01-03T00:00:00Z",
          updated_at: "2024-01-04T00:00:00Z",
          comments: 2,
          labels: ["enhancement"],
          body: null,
          pull_request: undefined,
        },
      ];

      mockRest.issues.listForRepo.mockResolvedValue({ data: mockIssues as never });

      const result = await collector.getIssues("owner", "repo", { limit: 10 });

      expect(result).toHaveLength(2);
      expect(result[0].number).toBe(1);
      expect(result[0].title).toBe("Bug: Fix error");
      expect(result[0].labels).toEqual(["bug", "priority"]);
      expect(result[1].labels).toEqual(["enhancement"]);
    });

    it("应该过滤掉 Pull Requests", async () => {
      const mockData = [
        { number: 1, title: "Issue 1", state: "open", user: { login: "u" }, created_at: "2024-01-01", updated_at: "2024-01-01", comments: 0, labels: [], body: "" },
        { number: 2, title: "PR #2", state: "open", user: { login: "u" }, created_at: "2024-01-01", updated_at: "2024-01-01", comments: 0, labels: [], body: "", pull_request: { url: "..." } },
      ];

      mockRest.issues.listForRepo.mockResolvedValue({ data: mockData as never });

      const result = await collector.getIssues("owner", "repo");

      expect(result).toHaveLength(1);
      expect(result[0].number).toBe(1);
    });
  });

  // ========================================================================
  // getCommits 测试
  // ========================================================================

  describe("getCommits", () => {
    it("应该成功获取 Commits 列表", async () => {
      const mockCommits = [
        {
          sha: "abc123",
          commit: { message: "First commit", author: { name: "Developer", date: "2024-01-01T00:00:00Z" } },
        },
        {
          sha: "def456",
          commit: { message: "Second commit", author: { name: "Developer", date: "2024-01-02T00:00:00Z" } },
        },
      ];

      mockRest.repos.listCommits.mockResolvedValue({ data: mockCommits as never });

      const result = await collector.getCommits("owner", "repo", 10);

      expect(result).toHaveLength(2);
      expect(result[0].sha).toBe("abc123");
      expect(result[0].message).toBe("First commit");
      expect(result[0].author).toBe("Developer");
    });
  });

  describe("getReleases", () => {
    it("过滤草稿并保留已发布的 prerelease", async () => {
      const published = {
        url: "https://api.github.com/repos/owner/repo/releases/1",
        tag_name: "v1.0.0-rc.1",
        created_at: "2026-08-17T00:00:00Z",
        published_at: "2026-08-17T01:00:00Z",
        draft: false,
        prerelease: true,
      };
      mockRest.repos.listReleases.mockResolvedValue({
        data: [
          published,
          { ...published, url: "https://api.github.com/repos/owner/repo/releases/2", draft: true },
          { ...published, url: "https://api.github.com/repos/owner/repo/releases/3", published_at: null },
        ],
      });

      expect((await collector.getReleases("owner", "repo")).map(({ id }) => id)).toEqual(["1", "3"]);
      await expect(collector.getReleases("owner", "repo", 5, { publicOnly: true }))
        .resolves.toMatchObject([{ id: "1", isPrerelease: true }]);
    });

    it("保留超过 int4 上限的 GitHub Release ID", async () => {
      mockRest.repos.listReleases.mockResolvedValue({
        data: [{
          id: 2147483648,
          tag_name: "v1.0.0",
          name: "v1.0.0",
          body: null,
          author: { login: "maintainer" },
          created_at: "2026-08-17T00:00:00Z",
          published_at: "2026-08-17T00:00:00Z",
          url: "https://api.github.com/repos/owner/repo/releases/2147483648",
          html_url: "https://github.com/owner/repo/releases/tag/v1.0.0",
          zipball_url: null,
          tarball_url: null,
          assets: [],
          prerelease: false,
        }],
      });

      const result = await collector.getReleases("owner", "repo");

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("2147483648");
    });

    it("从 API URL 保留超过 JavaScript 安全整数的 Release ID", async () => {
      mockRest.repos.listReleases.mockResolvedValue({
        data: [{
          id: 9007199254740992,
          tag_name: "v-safe-boundary",
          name: "v-safe-boundary",
          body: null,
          author: { login: "maintainer" },
          created_at: "2026-08-18T00:00:00Z",
          published_at: "2026-08-18T00:00:00Z",
          url: "https://api.github.com/repos/owner/repo/releases/9007199254740993",
          html_url: "https://github.com/owner/repo/releases/tag/v-safe-boundary",
          zipball_url: null,
          tarball_url: null,
          assets: [],
          prerelease: false,
        }],
      });

      const result = await collector.getReleases("owner", "repo");

      expect(result[0].id).toBe("9007199254740993");
    });

    it("没有 Release 时不再用 tag 哈希伪造 Release ID", async () => {
      mockRest.repos.listReleases.mockResolvedValue({ data: [] });
      mockRest.repos.listTags.mockResolvedValue({
        data: [{ name: "v1.0.0", commit: { sha: "abcdef" } }],
      });

      const result = await collector.getReleases("owner", "repo");

      expect(result).toEqual([]);
      expect(mockRest.repos.listTags).not.toHaveBeenCalled();
    });

    it("Release API 失败时抛错而不是伪装成成功空数组", async () => {
      mockRest.repos.listReleases.mockRejectedValueOnce(new Error("rate limited"));

      await expect(collector.getReleases("owner", "repo"))
        .rejects.toThrow("rate limited");
    });
  });

  describe("searchRepositories", () => {
    it("应该通过 GitHub Search 返回标准化候选仓库", async () => {
      mockRest.search.repos.mockResolvedValue({
        data: {
          items: [{
            id: 123,
            full_name: "owner/new-repo",
            name: "new-repo",
            owner: { login: "owner" },
            description: "A new repository",
            html_url: "https://github.com/owner/new-repo",
            stargazers_count: 42,
            forks_count: 3,
            open_issues_count: 1,
            language: "TypeScript",
            topics: ["agents"],
            created_at: "2026-07-10T00:00:00Z",
            updated_at: "2026-07-16T00:00:00Z",
            pushed_at: "2026-07-16T00:00:00Z",
          }],
        },
      });

      const result = await collector.searchRepositories(
        "created:>=2026-07-09 stars:>=10",
        { limit: 20 }
      );

      expect(mockRest.search.repos).toHaveBeenCalledWith({
        q: "created:>=2026-07-09 stars:>=10",
        per_page: 20,
        sort: "stars",
        order: "desc",
      });
      expect(result).toEqual([expect.objectContaining({
        githubRepoId: "123",
        fullName: "owner/new-repo",
        topics: ["agents"],
        stars: 42,
      })]);
    });

    it("拒绝超出 JavaScript 安全整数范围的 repository ID", async () => {
      mockRest.search.repos.mockResolvedValue({
        data: {
          items: [{
            id: Number.MAX_SAFE_INTEGER + 1,
            full_name: "owner/unsafe-id",
            name: "unsafe-id",
            owner: { login: "owner" },
            description: null,
            html_url: "https://github.com/owner/unsafe-id",
            stargazers_count: 0,
            forks_count: 0,
            open_issues_count: 0,
            language: null,
            topics: [],
            created_at: "2026-07-10T00:00:00Z",
            updated_at: "2026-07-16T00:00:00Z",
            pushed_at: "2026-07-16T00:00:00Z",
          }],
        },
      });

      await expect(collector.searchRepositories("owner:owner"))
        .rejects.toThrow(/safe integer/i);
    });
  });

  // ========================================================================
  // collectRepository 测试
  // ========================================================================

  describe("collectRepository", () => {
    it("应该完整采集仓库数据", async () => {
      // Mock 各 API 响应
      mockRest.repos.get.mockResolvedValue({
        data: {
          id: 987654321,
          full_name: "owner/repo",
          name: "repo",
          owner: { login: "owner" },
          description: "Test",
          html_url: "https://github.com/owner/repo",
          stargazers_count: 100,
          forks_count: 10,
          open_issues_count: 5,
          language: "TypeScript",
          license: { spdx_id: "MIT" },
          created_at: "2020-01-01",
          updated_at: "2024-01-01",
          pushed_at: "2024-01-01",
        },
      });

      mockRest.repos.getReadme.mockResolvedValue({ data: "# README" as unknown as string });
      mockRest.issues.listForRepo.mockResolvedValue({ data: [] });
      mockRest.repos.listCommits.mockResolvedValue({ data: [] });

      const result = await collector.collectRepository("owner", "repo", {
        includeReadme: true,
        includeIssues: true,
        includeCommits: true,
      });

      expect(result.repository.fullName).toBe("owner/repo");
      expect(result.readme).toBe("# README");
      expect(result.issues).toEqual([]);
      expect(result.commits).toEqual([]);
    });

    it("应该根据选项跳过部分数据采集", async () => {
      mockRest.repos.get.mockResolvedValue({
        data: {
          id: 987654321,
          full_name: "owner/repo", name: "repo", owner: { login: "owner" },
          description: "Test", html_url: "https://github.com/owner/repo",
          stargazers_count: 100, forks_count: 10, open_issues_count: 5,
          language: "TypeScript", license: { spdx_id: "MIT" },
          created_at: "2020-01-01", updated_at: "2024-01-01", pushed_at: "2024-01-01",
        },
      });

      mockRest.repos.getReadme.mockResolvedValue({ data: "# README" as unknown as string });
      mockRest.issues.listForRepo.mockResolvedValue({ data: [] });
      mockRest.repos.listCommits.mockResolvedValue({ data: [] });

      const result = await collector.collectRepository("owner", "repo", {
        includeReadme: false,
        includeIssues: false,
        includeCommits: false,
      });

      expect(result.readme).toBeNull();
      expect(mockRest.issues.listForRepo).not.toHaveBeenCalled();
      expect(mockRest.repos.listCommits).not.toHaveBeenCalled();
    });
  });
});
