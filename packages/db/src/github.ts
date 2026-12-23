/**
 * @package @devscope/db
 * @description GitHub 数据采集 - Octokit 客户端
 *
 * 使用 Octokit 获取 GitHub 仓库数据，包括：
 * - 仓库基础信息
 * - README 内容
 * - Issues 数据
 * - Commits 数据
 * - Pull Requests 数据
 * - 贡献者数据
 * - 分支与标签数据
 *
 * @module github
 */

import { Octokit } from "octokit";
import { classifyRepositoryLicense, normalizeGitHubRepositoryId, type RepositoryLicenseStatus } from "@devscope/shared";

// ============================================================================
// 类型定义
// ============================================================================

/**
 * GitHub 仓库信息
 */
export interface GitHubRepoInfo {
  isPrivate?: boolean;
  githubRepositoryId: string;
  fullName: string;
  name: string;
  owner: string;
  description: string | null;
  url: string;
  stars: number;
  forks: number;
  openIssues: number;
  language: string | null;
  license: string | null;
  licenseStatus?: RepositoryLicenseStatus;
  createdAt: Date;
  updatedAt: Date;
  pushedAt: Date;
}

export type GitHubAiPolicyExcerpt = { path: string; excerpt: string };

export interface GitHubContributionSignals {
  openIssueCount: number;
  openPrCount: number;
  recentMergedPrCount: number;
  recentExternalMergedPrCount: number;
  latestMergedPrAt: Date | null;
  aiPolicyFiles: string[];
  aiPolicyExcerpts: GitHubAiPolicyExcerpt[];
  fetchedAt: Date;
}

interface MergedPullRequestNode {
  mergedAt?: string | null;
  isCrossRepository?: boolean;
  authorAssociation?: string | null;
  author?: { __typename?: string; login?: string | null } | null;
}

const externalAssociations = new Set(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"]);
const maintainerAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function summarizeMergedPullRequests(nodes: readonly (MergedPullRequestNode | null)[]) {
  let recentMergedPrCount = 0;
  let recentExternalMergedPrCount = 0;
  let latestMergedPrAt: Date | null = null;

  for (const node of nodes) {
    if (typeof node?.mergedAt !== "string") continue;
    if (node.author?.__typename === "Bot" || node.author?.login?.toLowerCase().endsWith("[bot]")) {
      continue;
    }
    recentMergedPrCount++;
    const mergedAt = new Date(node.mergedAt);
    if (!Number.isNaN(mergedAt.getTime()) && (!latestMergedPrAt || mergedAt > latestMergedPrAt)) {
      latestMergedPrAt = mergedAt;
    }
    const association = node.authorAssociation ?? "";
    if (externalAssociations.has(association) ||
      (node.isCrossRepository === true && !maintainerAssociations.has(association))) {
      recentExternalMergedPrCount++;
    }
  }

  return { recentMergedPrCount, recentExternalMergedPrCount, latestMergedPrAt };
}

// Alias 顺序也是路径与摘录的优先级。
const aiPolicyPaths = {
  aiPolicy: "AI_POLICY.md",
  githubAiPolicy: ".github/AI_POLICY.md",
  docsAiPolicy: "docs/AI_POLICY.md",
  agents: "AGENTS.md",
  githubAgents: ".github/AGENTS.md",
  claude: "CLAUDE.md",
  githubClaude: ".github/CLAUDE.md",
  contributing: "CONTRIBUTING.md",
  githubContributing: ".github/CONTRIBUTING.md",
  docsContributing: "docs/CONTRIBUTING.md",
} as const;

interface PolicyObject {
  __typename?: string;
  byteSize?: number;
  isBinary?: boolean | null;
  text?: string | null;
}

type PolicyObjects = Partial<Record<keyof typeof aiPolicyPaths, PolicyObject | null>>;

const aiCollaborationKeywords = /\b(?:ai|llms?|gpt|chatgpt|claude|copilot|cursor|generative|vibe[- ]?cod\w*|machine[- ]?generated|ai[- ]?(?:generated|assisted)|slop|automated pr)\b|人工智能|大模型|生成式|AI\s*(?:生成|辅助|工具)/i;
const markdownHeadingOnly = /^[ \t]*#{1,6}[ \t]+\S[^\r\n]*$/;
const AI_POLICY_EXCERPT_MAX_CHARS = 480;
const DEFAULT_POLICY_EXCERPT_MAX_CHARS = 240;
// 为 PostgreSQL jsonb::text 额外插入的冒号/逗号空格留足余量，确保满足 <= 4096 字节 CHECK 约束。
const AI_POLICY_EXCERPTS_MAX_BYTES = 3968;

function cleanPolicyText(text: string): string {
  return text
    .replace(/<\/?[a-z][^<>]*>/gi, " ")
    .replace(/\[!\[[^[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, " ")
    .replace(/!\[[^[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g, " ")
    .replace(/\[([^[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-+*]|\d+[.)])[ \t]+/gm, "")
    .replace(/\bhttps?:\/\/[^\s<>"'\x60]+/gi, (url) => url.replace(/\?[^#]*/, ""))
    .replace(/\p{Cc}+/gu, " ")
    .replace(/(?<![\w.+%'-])[\w.+%'-]+@[\w.-]+\.[a-z]{2,}/gi, "[redacted-email]")
    .replace(/\b(?:bearer[ \t]+[a-z0-9._~+\/=-]+|(?:gh[pousr]_|github_pat_|sk-|dsk_)[a-z0-9_-]+)/gi, "[redacted-token]")
    .replace(/\s+/g, " ")
    .trim();
}

function extractContributingAiExcerpt(text: string): string | undefined {
  const blocks = text
    .split(/\r?\n[ \t]*\r?\n|\r?\n(?=[ \t]*#{2,6}[ \t]+)/)
    .map((raw) => ({ raw: raw.trim(), cleaned: cleanPolicyText(raw) }))
    .filter(({ cleaned }) => cleaned.length > 0);

  const hitIndex = blocks.findIndex(({ cleaned }) => aiCollaborationKeywords.test(cleaned));
  if (hitIndex < 0) return undefined;
  const hit = blocks[hitIndex];
  if (!markdownHeadingOnly.test(hit.raw)) return hit.cleaned;

  const bodyParts: string[] = [];
  for (let next = hitIndex + 1; next < blocks.length && bodyParts.length < 2; next++) {
    if (markdownHeadingOnly.test(blocks[next].raw)) break;
    bodyParts.push(blocks[next].cleaned);
  }
  return bodyParts.length > 0 ? `${hit.cleaned}: ${bodyParts.join(" ")}` : hit.cleaned;
}

export function extractAiPolicySignals(objects: PolicyObjects) {
  const aiPolicyFiles: string[] = [];
  const aiPolicyExcerpts: GitHubAiPolicyExcerpt[] = [];

  for (const alias of Object.keys(aiPolicyPaths) as Array<keyof typeof aiPolicyPaths>) {
    const path = aiPolicyPaths[alias];
    const blob = objects[alias];
    if (!blob || (typeof blob.byteSize !== "number" && blob.__typename !== "Blob")) continue;
    // 固定 alias 表的路径唯一，且总数低于 16。
    aiPolicyFiles.push(path);
    if (aiPolicyExcerpts.length >= 4 || blob.isBinary || (blob.byteSize ?? 0) > 512 * 1024 || !blob.text) {
      continue;
    }

    const text = blob.text
      .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^[ \t]{0,3}\1[`~]*[ \t]*(?=\r?$)|(?![\s\S]))/gm, "\n\n")
      .replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
    const excerptSource = path.endsWith("CONTRIBUTING.md")
      ? extractContributingAiExcerpt(text)
      : cleanPolicyText(text);
    if (!excerptSource) continue;

    const maxChars = path.endsWith("AI_POLICY.md")
      ? AI_POLICY_EXCERPT_MAX_CHARS
      : DEFAULT_POLICY_EXCERPT_MAX_CHARS;
    const excerpt = excerptSource.length > maxChars
      ? excerptSource.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
      : excerptSource;
    const entry = { path, excerpt };
    if (Buffer.byteLength(JSON.stringify([...aiPolicyExcerpts, entry])) <= AI_POLICY_EXCERPTS_MAX_BYTES) {
      aiPolicyExcerpts.push(entry);
    }
  }

  return { aiPolicyFiles, aiPolicyExcerpts };
}

const contributionSignalsQuery = `
  query RepositoryContributionSignals($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      isPrivate
      issues(states: OPEN) { totalCount }
      pullRequests(states: OPEN) { totalCount }
      mergedPullRequests: pullRequests(first: 20, states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { mergedAt isCrossRepository authorAssociation author { __typename login } }
      }
      ${Object.entries(aiPolicyPaths).map(([alias, path]) => `${alias}: object(expression: "HEAD:${path}") { __typename ... on Blob { byteSize isBinary text } }`).join("\n      ")}
    }
  }
`;

// Octokit 的限流重试独立于 5xx 重试。探针遇到限流时直接交给快照失败分支。
function handleRateLimit(message: string) {
  return (
    retryAfter: number,
    options: { method: string; url: string; request: { retries?: number; retryCount?: number } },
    octokit: { log: Pick<Console, "warn" | "info"> },
  ) => {
    octokit.log.warn(`${message} for request ${options.method} ${options.url}`);
    if (options.request.retries === 0 || options.request.retryCount !== 0) return false;
    octokit.log.info(`Retrying after ${retryAfter} seconds!`);
    return true;
  };
}

/**
 * Release 数据
 */
export interface GitHubRelease {
  id: string;
  tagName: string;
  name: string;
  body: string | null;
  author: string;
  createdAt: Date;
  publishedAt: Date | null;
  url: string;
  htmlUrl: string;
  zipUrl: string;
  tarUrl: string;
  assets: Array<{
    name: string;
    size: number;
    downloadCount: number;
    url: string;
    browserDownloadUrl: string;
  }>;
  isPrerelease: boolean;
}

function releaseIdFromApiUrl(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    throw new TypeError("GitHub Release API URL is invalid");
  }

  const match = pathname.match(/\/releases\/([1-9]\d*)\/?$/);
  if (!match) {
    throw new TypeError("GitHub Release API URL does not contain a decimal release ID");
  }
  return match[1];
}

/**
 * Issue 数据
 */
export interface GitHubIssue {
  number: number;
  title: string;
  state: string;
  author: string;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  comments: number;
  labels: string[];
  body: string | null;
}

/**
 * Commit 数据
 */
export interface GitHubCommit {
  sha: string;
  message: string;
  author: string;
  date: Date;
}

/**
 * Pull Request 数据
 */
export interface GitHubPullRequest {
  number: number;
  title: string;
  state: string;
  author: string;
  createdAt: Date;
  updatedAt: Date;
  mergedAt: Date | null;
  closedAt: Date | null;
  additions: number;
  deletions: number;
  comments: number;
  reviewComments: number;
  labels: string[];
}

/**
 * 贡献者数据
 */
export interface GitHubContributor {
  login: string;
  contributions: number;
  type: string;
}

/**
 * 分支数据
 */
export interface GitHubBranch {
  name: string;
  commit: {
    sha: string;
    url: string;
  };
  protected: boolean;
}

/**
 * 标签数据
 */
export interface GitHubTag {
  name: string;
  commit: {
    sha: string;
    url: string;
  };
  zipballUrl: string;
  tarballUrl: string;
  node_id: string;
}

/**
 * 仓库内容文件
 */
export interface GitHubContentFile {
  name: string;
  path: string;
  type: string;
  size: number;
  url: string;
}

/**
 * 用户关注的仓库
 */
export interface GitHubFollowingRepo {
  isPrivate?: boolean;
  githubRepositoryId: string;
  fullName: string;
  name: string;
  owner: string;
  description: string | null;
  url: string;
  stars: number;
  language: string | null;
  updatedAt: Date;
  starredAt: Date;
}

/**
 * GitHub Search 返回的候选仓库
 */
export interface GitHubSearchRepo {
  githubRepoId: string;
  fullName: string;
  name: string;
  owner: string;
  description: string | null;
  url: string;
  stars: number;
  forks: number;
  openIssues: number;
  language: string | null;
  topics: string[];
  createdAt: Date;
  updatedAt: Date;
  pushedAt: Date;
}

/**
 * 仓库详细统计数据
 */
export interface GitHubRepoStats {
  // 基础信息
  repository: GitHubRepoInfo;

  // 代码活跃度
  commitFrequency: {
    lastCommitDate: Date;
    commitsLast7Days: number;
    commitsLast30Days: number;
    commitsLast90Days: number;
    totalBranches: number;
    totalTags: number;
    defaultBranch: string;
  };

  // Issues 统计
  issuesStats: {
    openIssues: number;
    closedIssues: number;
    totalIssues: number;
    avgResolutionTime: number; // 小时
    openIssuesLast7Days: number;
    closedIssuesLast7Days: number;
    issuesWithNoAssignee: number;
    issuesStaleOver30Days: number;
  };

  // Pull Requests 统计
  prStats: {
    openPRs: number;
    mergedPRs: number;
    closedPRs: number;
    totalPRs: number;
    avgMergeTime: number; // 小时
    openPRsLast7Days: number;
    mergedPRsLast7Days: number;
    prsWithNoReview: number;
    prsStaleOver30Days: number;
  };

  // 贡献者统计
  contributorsStats: {
    totalContributors: number;
    topContributors: Array<{ login: string; contributions: number }>;
    newContributorsLast30Days: number;
  };

  // 社区文件
  communityFiles: {
    hasContributing: boolean;
    hasCodeOfConduct: boolean;
    hasSecurity: boolean;
    hasSupport: boolean;
    hasLicense: boolean;
    hasReadme: boolean;
  };
}

// ============================================================================
// GitHub 客户端
// ============================================================================

export class GitHubCredentialRequiredError extends Error {
  constructor() {
    super("需要显式提供 GitHub 凭据");
    this.name = "GitHubCredentialRequiredError";
  }
}

export class PrivateRepositoryNotAllowedError extends Error {
  constructor() {
    super("仅允许访问已确认公开的 GitHub 仓库");
    this.name = "PrivateRepositoryNotAllowedError";
  }
}

interface GitHubCollectorOptions {
  allowEnvFallback?: boolean;
}

async function requirePublicRepository(repository: Promise<GitHubRepoInfo>): Promise<void> {
  if ((await repository).isPrivate !== false) throw new PrivateRepositoryNotAllowedError();
}

/**
 * GitHub 数据采集客户端
 */
export class GitHubCollector {
  private octokit: Octokit;
  private readonly hasAuth: boolean;

  constructor(token?: string, options?: GitHubCollectorOptions) {
    const allowEnvFallback = options?.allowEnvFallback !== false;
    const auth = allowEnvFallback ? token || process.env.GITHUB_TOKEN : token?.trim();
    if (!allowEnvFallback && !auth) throw new GitHubCredentialRequiredError();
    this.hasAuth = Boolean(auth);
    this.octokit = new Octokit({
      auth,
      throttle: {
        onRateLimit: handleRateLimit("Request quota exhausted"),
        onSecondaryRateLimit: handleRateLimit("SecondaryRateLimit detected"),
      },
    });
  }

  hasAuthToken(): boolean {
    return this.hasAuth;
  }

  async getContributionSignals(
    owner: string,
    repo: string,
    options?: { publicOnly?: boolean },
  ): Promise<GitHubContributionSignals> {
    const { repository } = await this.octokit.graphql<{
      repository: (PolicyObjects & {
        isPrivate?: boolean;
        issues: { totalCount: number };
        pullRequests: { totalCount: number };
        mergedPullRequests: { nodes: (MergedPullRequestNode | null)[] | null };
      }) | null;
    }>(contributionSignalsQuery, { owner, name: repo, request: { retries: 0 } });

    if (!repository) throw new Error("GitHub GraphQL returned no repository for " + owner + "/" + repo);
    if (options?.publicOnly && repository.isPrivate !== false) throw new PrivateRepositoryNotAllowedError();

    return {
      openIssueCount: repository.issues.totalCount,
      openPrCount: repository.pullRequests.totalCount,
      ...summarizeMergedPullRequests(repository.mergedPullRequests.nodes ?? []),
      ...extractAiPolicySignals(repository),
      fetchedAt: new Date(),
    };
  }

  /**
   * 获取仓库基础信息
   */
  async getRepository(owner: string, repo: string): Promise<GitHubRepoInfo> {
    const { data } = await this.octokit.rest.repos.get({
      owner,
      repo,
    });

    return {
      githubRepositoryId: normalizeGitHubRepositoryId(data.id),
      isPrivate: typeof data.private === "boolean" ? Boolean(data.private) : undefined,
      fullName: data.full_name,
      name: data.name,
      owner: data.owner.login,
      description: data.description,
      url: data.html_url,
      stars: data.stargazers_count,
      forks: data.forks_count,
      openIssues: data.open_issues_count,
      language: data.language,
      license: data.license?.spdx_id || null,
      licenseStatus: classifyRepositoryLicense(data.license?.spdx_id),
      createdAt: new Date(data.created_at),
      updatedAt: new Date(data.updated_at),
      pushedAt: new Date(data.pushed_at),
    };
  }

  /** 获取根目录许可证文本，用于识别 GitHub 无 SPDX 的 source-available 条款。 */
  async getLicenseText(owner: string, repo: string): Promise<string | null> {
    for (const path of ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING", "COPYING.md", "COPYING.txt"]) {
      try {
        const { data } = await this.octokit.rest.repos.getContent({
          owner,
          repo,
          path,
          mediaType: { format: "raw" },
        });
        if (typeof data === "string") return data;
      } catch (error: unknown) {
        if ((error as { status?: number }).status === 404) continue;
        throw error;
      }
    }
    return null;
  }

  /**
   * 获取 README 内容
   *
   * @param owner - 仓库所有者
   * @param repo - 仓库名
   * @returns README 内容（markdown）和 raw URL
   */
  async getReadme(owner: string, repo: string): Promise<{
    content: string;
    url: string;
  } | null> {
    try {
      const { data } = await this.octokit.rest.repos.getReadme({
        owner,
        repo,
        mediaType: {
          format: "raw",
        },
      });

      // 获取 raw URL
      const url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`;

      return {
        content: data as unknown as string,
        url,
      };
    } catch (error: unknown) {
      const err = error as { status?: number };
      if (err.status === 404) {
        // README 不存在
        return null;
      }
      throw error;
    }
  }



  /**
   * 获取 Commits
   */
  async getCommits(
    owner: string,
    repo: string,
    limit: number = 10
  ): Promise<GitHubCommit[]> {
    const { data } = await this.octokit.rest.repos.listCommits({
      owner,
      repo,
      per_page: limit,
    });

    // GitHub 的 Issues API 同时返回 Pull Requests，需要显式排除。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.filter((item: any) => !item.pull_request).map((item: any) => ({
      sha: item.sha,
      message: item.commit.message,
      author: item.commit.author?.name || "unknown",
      date: new Date(item.commit.author?.date || ""),
    }));
  }

  /**
   * 获取用户关注的仓库列表
   *
   * @param username - GitHub 用户名（不传则获取认证用户的关注列表）
   * @param limit - 返回数量限制，默认 100
   * @returns 用户关注的仓库列表
   */
  async getFollowing(
    username?: string,
    limit: number = 100,
    options?: { publicOnly?: boolean },
  ): Promise<GitHubFollowingRepo[]> {
    const repos: GitHubFollowingRepo[] = [];
    let page = 1;
    const perPage = 100;

    while (repos.length < limit) {
      // 根据是否传入 username 选择不同的 API 端点

      // 使用 star+json media type 以获取 starred_at 字段
      const requestPath = username
        ? `/users/${username}/starred`
        : "/user/starred";
      const { data } = await this.octokit.request(`GET ${requestPath}`, {
        per_page: perPage,
        page,
        sort: "created",
        headers: { accept: "application/vnd.github.star+json" },
      });

      if (data.length === 0) break;

      for (const item of data) {
        if (repos.length >= limit) break;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const repo = (item as any).repo || item;
        if (options?.publicOnly && repo.private !== false) continue;
        // starred_at 在 item 顶层，不在 repo 内
        const starredAt = (item as any).starred_at || repo.updated_at;

        repos.push({
          githubRepositoryId: normalizeGitHubRepositoryId(repo.id),
          isPrivate: typeof repo.private === "boolean" ? repo.private : undefined,
          fullName: repo.full_name,
          name: repo.name,
          owner: repo.owner.login,
          description: repo.description,
          url: repo.html_url,
          stars: repo.stargazers_count,
          language: repo.language,
          updatedAt: new Date(repo.updated_at),
          starredAt: new Date(starredAt),
        });
      }

      if (data.length < perPage) break;
      page++;
    }

    return repos;
  }

  /**
   * 使用 GitHub 官方 Search API 发现候选仓库。
   */
  async searchRepositories(
    query: string,
    options: {
      limit?: number;
      sort?: "stars" | "forks" | "help-wanted-issues" | "updated";
      order?: "asc" | "desc";
    } = {}
  ): Promise<GitHubSearchRepo[]> {
    const { limit = 20, sort = "stars", order = "desc" } = options;
    const { data } = await this.octokit.rest.search.repos({
      q: query,
      per_page: Math.min(limit, 100),
      sort,
      order,
    });

    return data.items.slice(0, limit).map((repo) => ({
      githubRepoId: normalizeGitHubRepositoryId(repo.id),
      fullName: repo.full_name,
      name: repo.name,
      owner: repo.owner?.login || repo.full_name.split("/")[0],
      description: repo.description,
      url: repo.html_url,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      openIssues: repo.open_issues_count,
      language: repo.language,
      topics: repo.topics ?? [],
      createdAt: new Date(repo.created_at),
      updatedAt: new Date(repo.updated_at),
      pushedAt: new Date(repo.pushed_at),
    }));
  }

  /**
   * 获取 Pull Requests
   */
  async getPullRequests(
    owner: string,
    repo: string,
    options: {
      state?: "open" | "closed" | "all";
      limit?: number;
      sort?: "created" | "updated" | "popularity" | "long-running";
    } = {}
  ): Promise<GitHubPullRequest[]> {
    const { state = "all", limit = 100, sort = "created" } = options;

    const { data } = await this.octokit.rest.pulls.list({
      owner,
      repo,
      state,
      per_page: limit,
      sort,
      direction: "desc",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.filter((item: any) => !item.pull_request).map((item: any) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      author: item.user?.login || "unknown",
      createdAt: new Date(item.created_at),
      updatedAt: new Date(item.updated_at),
      mergedAt: item.merged_at ? new Date(item.merged_at) : null,
      closedAt: item.closed_at ? new Date(item.closed_at) : null,
      additions: item.additions || 0,
      deletions: item.deletions || 0,
      comments: item.comments || 0,
      reviewComments: item.review_comments || 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      labels: item.labels.map((l: any) => (typeof l === "string" ? l : l.name)),
    }));
  }

  /**
   * 获取 Issues
   */
  async getIssues(
    owner: string,
    repo: string,
    options: {
      state?: "open" | "closed" | "all";
      limit?: number;
      sort?: "created" | "updated" | "comments";
    } = {}
  ): Promise<GitHubIssue[]> {
    const { state = "all", limit = 100, sort = "created" } = options;

    const { data } = await this.octokit.rest.issues.listForRepo({
      owner,
      repo,
      state,
      per_page: limit,
      sort,
      direction: "desc",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.filter((item: any) => !item.pull_request).map((item: any) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      author: item.user?.login || "unknown",
      createdAt: new Date(item.created_at),
      updatedAt: new Date(item.updated_at),
      closedAt: item.closed_at ? new Date(item.closed_at) : null,
      comments: item.comments || 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      labels: item.labels.map((l: any) => (typeof l === "string" ? l : l.name)),
      body: item.body || null,
    }));
  }

  /**
   * 获取贡献者列表
   */
  async getContributors(
    owner: string,
    repo: string,
    limit: number = 100
  ): Promise<GitHubContributor[]> {
    const { data } = await this.octokit.rest.repos.listContributors({
      owner,
      repo,
      per_page: limit,
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.map((item: any) => ({
      login: item.login,
      contributions: item.contributions,
      type: item.type,
    }));
  }

  /**
   * 获取分支列表
   */
  async getBranches(
    owner: string,
    repo: string,
    limit: number = 100
  ): Promise<GitHubBranch[]> {
    const { data } = await this.octokit.rest.repos.listBranches({
      owner,
      repo,
      per_page: limit,
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.map((item: any) => ({
      name: item.name,
      commit: {
        sha: item.commit.sha,
        url: item.commit.url,
      },
      protected: item.protected || false,
    }));
  }

  /**
   * 获取标签列表
   */
  async getTags(
    owner: string,
    repo: string,
    limit: number = 100
  ): Promise<GitHubTag[]> {
    const { data } = await this.octokit.rest.repos.listTags({
      owner,
      repo,
      per_page: limit,
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return data.map((item: any) => ({
      name: item.name,
      commit: {
        sha: item.commit.sha,
        url: item.commit.url,
      },
      zipballUrl: item.zipball_url,
      tarballUrl: item.tarball_url,
      node_id: item.node_id,
    }));
  }

  /**
   * 获取指定时间范围内的提交统计
   */
  async getCommitStats(
    owner: string,
    repo: string,
    days: number = 90
  ): Promise<{
    last7Days: number;
    last30Days: number;
    last90Days: number;
    lastCommitDate: Date;
  }> {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // 获取指定时间范围内的提交
    const { data: commits } = await this.octokit.rest.repos.listCommits({
      owner,
      repo,
      since: since.toISOString(),
      per_page: 100,
    });

    // 额外获取最近一次提交（不受 since 限制）
    let lastCommitDate: Date;
    try {
      const { data: allCommits } = await this.octokit.rest.repos.listCommits({
        owner,
        repo,
        per_page: 1, // 只获取最新的一个提交
      });

      if (allCommits.length > 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        lastCommitDate = new Date(allCommits[0].commit.author?.date || allCommits[0].commit.committer?.date || 0);
      } else {
        lastCommitDate = new Date(0);
      }
    } catch {
      // 如果获取失败，回退到使用 commits 数组中的第一个
      lastCommitDate = commits.length > 0
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          new Date(commits[0].commit.author?.date || 0)
        : new Date(0);
    }

    const now = Date.now();
    const last7Days = commits.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c: any) => now - new Date(c.commit.author?.date || 0).getTime() <= 7 * 24 * 60 * 60 * 1000
    ).length;
    const last30Days = commits.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c: any) => now - new Date(c.commit.author?.date || 0).getTime() <= 30 * 24 * 60 * 60 * 1000
    ).length;

    return {
      last7Days,
      last30Days,
      last90Days: commits.length,
      lastCommitDate,
    };
  }

  /**
   * 检查社区文件是否存在
   */
  async checkCommunityFiles(
    owner: string,
    repo: string
  ): Promise<{
    hasContributing: boolean;
    hasCodeOfConduct: boolean;
    hasSecurity: boolean;
    hasSupport: boolean;
    hasLicense: boolean;
    hasReadme: boolean;
  }> {
    const results = {
      hasContributing: false,
      hasCodeOfConduct: false,
      hasSecurity: false,
      hasSupport: false,
      hasLicense: false,
      hasReadme: false,
    };

    try {
      const { data } = await this.octokit.rest.repos.getContent({
        owner,
        repo,
        path: "",
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const files = Array.isArray(data) ? data : [];

      for (const file of files) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const name = (file as any).name?.toUpperCase() || "";
        if (name.includes("CONTRIBUTING")) results.hasContributing = true;
        if (name.includes("CODE_OF_CONDUCT")) results.hasCodeOfConduct = true;
        if (name.includes("SECURITY")) results.hasSecurity = true;
        if (name.includes("SUPPORT")) results.hasSupport = true;
        if (name.includes("LICENSE")) results.hasLicense = true;
        if (name.includes("README")) results.hasReadme = true;
      }
    } catch (error) {
      // 忽略错误，使用默认值
    }

    return results;
  }

  /**
   * 获取仓库 Releases
   * @description 获取仓库最近的正式 Releases
   */
  async getReleases(
    owner: string,
    repo: string,
    limit: number = 5,
    options?: { publicOnly?: boolean },
  ): Promise<GitHubRelease[]> {
    try {
      // 先尝试获取正式的 releases
      const { data: releases } = await this.octokit.rest.repos.listReleases({
        owner,
        repo,
        per_page: limit,
      });

      return releases
        .filter((release) => release.draft !== true && (!options?.publicOnly || Boolean(release.published_at)))
        .map((release: any) => ({
          // Octokit parses JSON integer IDs as JavaScript numbers. The API URL
          // retains the exact decimal ID even beyond Number.MAX_SAFE_INTEGER.
          id: releaseIdFromApiUrl(release.url),
          tagName: release.tag_name,
          name: release.name || release.tag_name,
          body: release.body,
          author: release.author?.login || "unknown",
          createdAt: new Date(release.created_at),
          publishedAt: release.published_at ? new Date(release.published_at) : null,
          url: release.url,
          htmlUrl: release.html_url,
          zipUrl: release.zipball_url,
          tarUrl: release.tarball_url,
          assets: (release.assets || []).map((asset: any) => ({
            name: asset.name,
            size: asset.size,
            downloadCount: asset.download_count,
            url: asset.url,
            browserDownloadUrl: asset.browser_download_url,
          })),
          isPrerelease: release.prerelease || false,
        }));
    } catch (error) {
      console.error(`[getReleases] Failed to fetch releases for ${owner}/${repo}:`, error);
      throw error;
    }
  }

  /**
   * 获取仓库详细统计数据（完整分析）
   */
  async getRepositoryStats(
    owner: string,
    repo: string,
    options?: { publicOnly?: boolean },
  ): Promise<GitHubRepoStats> {
    const repositoryRequest = this.getRepository(owner, repo);
    if (options?.publicOnly) await requirePublicRepository(repositoryRequest);

    // 并行获取详细数据
    const [
      repository,
      branches,
      tags,
      contributors,
      openIssues,
      closedIssues,
      allPRs,
      commitStats,
      communityFiles,
    ] = await Promise.all([
      repositoryRequest,
      this.getBranches(owner, repo),
      this.getTags(owner, repo),
      this.getContributors(owner, repo),
      this.getIssues(owner, repo, { state: "open", limit: 100 }),
      this.getIssues(owner, repo, { state: "closed", limit: 100 }),
      this.getPullRequests(owner, repo, { state: "all", limit: 100 }),
      this.getCommitStats(owner, repo),
      this.checkCommunityFiles(owner, repo),
    ]);

    const now = Date.now();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    // 计算 Issues 统计
    const issuesStats = {
      openIssues: openIssues.length,
      closedIssues: closedIssues.length,
      totalIssues: openIssues.length + closedIssues.length,
      avgResolutionTime: 0,
      openIssuesLast7Days: openIssues.filter((i) => i.createdAt.getTime() > sevenDaysAgo).length,
      closedIssuesLast7Days: closedIssues.filter((i) => i.closedAt && i.closedAt.getTime() > sevenDaysAgo).length,
      issuesWithNoAssignee: 0, // 需要额外的 API 调用
      issuesStaleOver30Days: openIssues.filter(
        (i) => now - i.updatedAt.getTime() > 30 * 24 * 60 * 60 * 1000
      ).length,
    };

    // 计算平均解决时间
    const resolvedIssues = closedIssues.filter((i) => i.closedAt);
    if (resolvedIssues.length > 0) {
      const totalHours = resolvedIssues.reduce(
        (sum, i) => sum + (i.closedAt!.getTime() - i.createdAt.getTime()) / (1000 * 60 * 60),
        0
      );
      issuesStats.avgResolutionTime = totalHours / resolvedIssues.length;
    }

    // 计算 PR 统计
    const openPRs = allPRs.filter((pr) => pr.state === "open");
    const mergedPRs = allPRs.filter((pr) => pr.mergedAt);
    const closedPRs = allPRs.filter((pr) => pr.state === "closed" && !pr.mergedAt);

    const prStats = {
      openPRs: openPRs.length,
      mergedPRs: mergedPRs.length,
      closedPRs: closedPRs.length,
      totalPRs: allPRs.length,
      avgMergeTime: 0,
      openPRsLast7Days: openPRs.filter((pr) => pr.createdAt.getTime() > sevenDaysAgo).length,
      mergedPRsLast7Days: mergedPRs.filter((pr) => pr.mergedAt && pr.mergedAt.getTime() > sevenDaysAgo).length,
      prsWithNoReview: 0, // 需要额外的 API 调用
      prsStaleOver30Days: openPRs.filter(
        (pr) => now - pr.updatedAt.getTime() > 30 * 24 * 60 * 60 * 1000
      ).length,
    };

    // 计算平均合并时间
    if (mergedPRs.length > 0) {
      const totalHours = mergedPRs.reduce(
        (sum, pr) => sum + (pr.mergedAt!.getTime() - pr.createdAt.getTime()) / (1000 * 60 * 60),
        0
      );
      prStats.avgMergeTime = totalHours / mergedPRs.length;
    }

    // 计算贡献者统计
    // 简化的新贡献者检测（实际需要更复杂的逻辑）
    const contributorsStats = {
      totalContributors: contributors.length,
      topContributors: contributors.slice(0, 10).map((c) => ({
        login: c.login,
        contributions: c.contributions,
      })),
      newContributorsLast30Days: 0, // 需要额外的 API 调用来确定
    };

    return {
      repository,
      commitFrequency: {
        lastCommitDate: commitStats.lastCommitDate,
        commitsLast7Days: commitStats.last7Days,
        commitsLast30Days: commitStats.last30Days,
        commitsLast90Days: commitStats.last90Days,
        totalBranches: branches.length,
        totalTags: tags.length,
        defaultBranch: repository.name,
      },
      issuesStats,
      prStats,
      contributorsStats,
      communityFiles,
    };
  }

  /**
   * 完整采集仓库数据（旧方法，保持兼容性）
   */
  async collectRepository(
    owner: string,
    repo: string,
    options: {
      includeReadme?: boolean;
      includeIssues?: boolean;
      includeCommits?: boolean;
      issuesLimit?: number;
      commitsLimit?: number;
      publicOnly?: boolean;
    } = {}
  ): Promise<{
    repository: GitHubRepoInfo;
    readme: string | null;
    readmeUrl: string | null;
    issues: GitHubIssue[];
    commits: GitHubCommit[];
  }> {
    const {
      includeReadme = true,
      includeIssues = true,
      includeCommits = false,
      issuesLimit = 20,
      commitsLimit = 10,
    } = options;

    const repositoryRequest = this.getRepository(owner, repo);
    if (options.publicOnly) await requirePublicRepository(repositoryRequest);

    const [repository, readmeData, issues, commits] = await Promise.all([
      repositoryRequest,
      includeReadme ? this.getReadme(owner, repo) : Promise.resolve(null),
      includeIssues
        ? this.getIssues(owner, repo, { limit: issuesLimit })
        : Promise.resolve([]),
      includeCommits
        ? this.getCommits(owner, repo, commitsLimit)
        : Promise.resolve([]),
    ]);

    return {
      repository,
      readme: readmeData?.content || null,
      readmeUrl: readmeData?.url || null,
      issues,
      commits,
    };
  }
}

// ============================================================================
// 便捷函数
// ============================================================================

/**
 * 创建默认的 GitHub 采集客户端
 */
export function createGitHubCollector(token?: string, options?: GitHubCollectorOptions): GitHubCollector {
  return new GitHubCollector(token, options);
}

/**
 * 从仓库全名解析 owner 和 repo
 */
export function parseRepoFullName(fullName: string): {
  owner: string;
  repo: string;
} {
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid repository full name: ${fullName}`);
  }
  return { owner, repo };
}
