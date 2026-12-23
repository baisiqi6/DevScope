import { describe, expect, it, vi } from "vitest";
import { createDevScopeClient, type DevScopeClient } from "./client";

function createMockFetch(responses: Record<string, unknown>) {
  return vi.fn(async (url: string | URL | Request) => {
    const path = typeof url === "string" ? url : url.toString();

    for (const [key, value] of Object.entries(responses)) {
      if (path.includes(key)) {
        return new Response(
          JSON.stringify({ result: { data: value } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    return new Response(
      JSON.stringify({ result: { data: null } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof globalThis.fetch;
}

function createClientWithMockFetch(responses: Record<string, unknown>): DevScopeClient {
  return createDevScopeClient({
    baseUrl: "http://localhost:3100",
    fetch: createMockFetch(responses),
  });
}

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

describe("DevScope Client 新增方法", () => {
  it("sends digest defaults and validates lossless Release IDs in the response", async () => {
    const sourceGroups = [{ groupId: 2, groupName: "框架", isDirect: true }];
    const release = {
      id: "9007199254740993", repoId: 7, repoFullName: "owner/repo", tagName: "v1", name: "Release",
      createdAt: "2026-08-19T00:00:00.000Z", publishedAt: null,
      htmlUrl: "https://github.com/owner/repo/releases/tag/v1", isPrerelease: false, sourceGroups,
    };
    const digest = {
      group: { id: 2, name: "框架", description: null, directRepoCount: 1, aggregateRepoCount: 1, includeSubgroups: true },
      window: { days: 7, since: "2026-08-15T00:00:00.000Z", until: "2026-08-22T00:00:00.000Z" },
      summary: {
        repoCount: 1, releaseCount: 1, reposWithReleasesCount: 1, reposWithRecentMergedPrCount: 0,
        activeRepoCount: 1, recentlyFetchedRepoCount: 0, staleRepoCount: 1,
      },
      recentReleases: [release], activeRepositories: [], staleRepositories: [],
    };
    const fetch = createMockFetch({ "groups.getActivityDigest": digest });
    const client = createDevScopeClient({ baseUrl: "http://localhost:3100", fetch });
    await expect(client.getGroupActivityDigest({ groupId: 2 })).resolves.toEqual(digest);
    const [[url, request]] = vi.mocked(fetch).mock.calls;
    expect(request?.method).toBe("GET");
    expect(JSON.parse(new URL(String(url)).searchParams.get("input")!))
      .toEqual({ 0: { groupId: 2, days: 7, includeSubgroups: true } });
    expect(() => client.getGroupActivityDigest({ groupId: 2, days: 0 })).toThrow();
    expect(fetch).toHaveBeenCalledOnce();

    for (const id of [42, "01", "0", "-1", "1e3"]) {
      const invalid = createClientWithMockFetch({
        "groups.getActivityDigest": { ...digest, recentReleases: [{ ...release, id }] },
      });
      await expect(invalid.getGroupActivityDigest({ groupId: 2, days: 30, includeSubgroups: false }))
        .rejects.toThrow();
    }
  });

  it("请求、查询并读取外部资源正文时校验输出", async () => {
    const client = createClientWithMockFetch({
      "externalResources.enableContent": { resourceId: 9, ingestionMode: "content", status: "not_requested", error: null, fetchedAt: null },
      "externalResources.requestContent": { resourceId: 9, status: "pending", error: null, fetchedAt: null },
      "externalResources.getContentStatus": { resourceId: 9, status: "completed", error: null, fetchedAt: "2026-09-01T00:00:00.000Z" },
      "externalResources.readContent": { resourceId: 9, status: "completed", error: null, fetchedAt: "2026-09-01T00:00:00.000Z", contentType: "html", text: "正文", finalUrl: "https://example.com/article" },
    });

    await expect(client.enableExternalResourceContent(9)).resolves.toMatchObject({ ingestionMode: "content", status: "not_requested" });
    await expect(client.requestExternalResourceContent(9)).resolves.toMatchObject({ status: "pending" });
    await expect(client.getExternalResourceContentStatus(9)).resolves.toMatchObject({ status: "completed" });
    await expect(client.readExternalResourceContent(9)).resolves.toMatchObject({ contentType: "html", text: "正文" });
  });

  it("保存并读取外部资源预览卡片", async () => {
    const resource = {
      id: 9,
      resourceType: "website",
      url: "https://example.com/design",
      canonicalUrl: "https://example.com/design",
      title: "Design",
      description: null,
      siteName: "Example",
      author: null,
      publishedAt: null,
      faviconUrl: null,
      previewImageUrl: null,
      metadata: { source: "manual" },
      ingestionMode: "preview_only",
      contentStatus: "not_requested",
      contentFetchedAt: null,
      contentError: null,
      notes: "保存",
      tags: ["ui"],
      isRead: false,
      isPinned: true,
      createdAt: "2026-08-28T00:00:00.000Z",
      updatedAt: "2026-08-28T00:00:00.000Z",
    };
    const client = createClientWithMockFetch({
      "externalResources.save": { created: true, resource },
      "externalResources.list": [resource],
    });

    await expect(client.saveExternalResource({
      url: resource.url,
      resourceType: "website",
      metadata: resource.metadata,
      tags: resource.tags,
      notes: resource.notes,
    })).resolves.toMatchObject({ created: true, resource: { id: 9 } });
    await expect(client.listExternalResources()).resolves.toEqual([resource]);
  });

  it("updateRepoNote 调用 mutation 并校验输出", async () => {
    const client = createClientWithMockFetch({
      updateRepoNote: { success: true },
    });

    const result = await client.updateRepoNote(1, "测试备注");
    expect(result).toEqual({ success: true });
  });

  it("forwards repository filters and keeps release IDs lossless on the query transport", async () => {
    const release = {
      id: "9007199254740993", tagName: "v1", name: "First", body: null, author: "maintainer",
      createdAt: "2026-01-01", publishedAt: null, htmlUrl: "https://example.com/releases/v1",
      zipUrl: null, tarUrl: null, assets: [], isPrerelease: false,
    };
    const priority = { success: true, repoId: 7, priority: 100 };
    const fetch = createMockFetch({
      getRepositories: [], getReleases: [release], updateRepoPriority: priority,
    });
    const client = createDevScopeClient({ baseUrl: "http://localhost:3100", fetch });
    const filters = {
      search: "repo", language: "TypeScript", groupId: 2, includeSubgroups: false,
      licenseStatus: "source_available", minPriority: 0, maxOpenPrs: 0, minExternalPrRatio: 0.25,
      hasAiPolicyFile: "AGENTS.md", sortBy: "externalPrRatio", sortOrder: "asc",
    } as const;
    await expect(client.listRepositories(filters)).resolves.toEqual([]);
    await expect(client.getRepositoryReleases(7)).resolves.toEqual([release]);
    await expect(client.updateRepoPriority(7, 100)).resolves.toEqual(priority);
    const [listCall, releaseCall, priorityCall] = vi.mocked(fetch).mock.calls;
    expect(JSON.parse(new URL(String(listCall[0])).searchParams.get("input")!))
      .toEqual({ "0": { ...filters, limit: 50, offset: 0 } });
    expect(JSON.parse(new URL(String(releaseCall[0])).searchParams.get("input")!))
      .toEqual({ "0": { repoId: 7, limit: 10 } });
    expect(priorityCall[1]?.method).toBe("POST");
    expect(JSON.parse(String(priorityCall[1]?.body))).toEqual({ "0": { repoId: 7, priority: 100 } });

    await expect(client.updateRepoPriority(7, 101)).rejects.toThrow();
    await expect(client.getRepositoryReleases(7, 2.5)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(3);
    const invalid = createClientWithMockFetch({ getReleases: [{ ...release, id: 42 }] });
    await expect(invalid.getRepositoryReleases(7)).rejects.toThrow();
  });

  it("preserves contribution signals in list and detail, including missing and null values", async () => {
    const summary = {
      id: 1, fullName: "owner/repo", name: "repo", owner: "owner",
      url: "https://github.com/owner/repo", stars: 1, forks: 0, openIssues: 2,
      licenseStatus: "unknown" as const,
    };
    const collected = { ...summary, ...contributionSignals, priority: 42 };
    const uncollected = { ...summary, id: 2, openIssueCount: null, contributionSignalsFetchedAt: null };
    const legacy = { ...summary, id: 3 };
    const detail = {
      ...collected,
      createdAt: "2026-01-01T00:00:00.000Z",
      chunkStats: { total: 0, readme: 0, issues: 0, commits: 0 },
    };
    const client = createClientWithMockFetch({
      "/getRepositories": [collected, uncollected, legacy],
      "/getRepository?": detail,
    });
    await expect(client.listRepositories()).resolves.toEqual([collected, uncollected, legacy]);
    await expect(client.getRepository(1)).resolves.toEqual(detail);

    const invalid = createClientWithMockFetch({
      "/getRepositories": [{ ...collected, aiPolicyExcerpts: [{ path: "AGENTS.md", excerpt: "" }] }],
    });
    await expect(invalid.listRepositories()).rejects.toThrow();
  });

  it("getGroupWithMembers 调用 query 并校验输出", async () => {
    const groupData = {
      id: 1,
      userId: 1,
      name: "测试分组",
      color: "blue",
      icon: "folder",
      description: null,
      orderIndex: 0,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      repoCount: 1,
      members: [{
        id: 1,
        groupId: 1,
        repoId: 5,
        orderIndex: 0,
        createdAt: "2026-07-01T00:00:00.000Z",
        repository: null,
      }],
    };
    const client = createClientWithMockFetch({
      "groups.getWithMembers": groupData,
    });

    const result = await client.getGroupWithMembers(1);
    expect(result.id).toBe(1);
    expect(result.name).toBe("测试分组");
    expect(result.members).toHaveLength(1);
  });

  it("createGroup 校验输入并调用 mutation", async () => {
    const groupResult = {
      id: 2,
      userId: 1,
      parentId: null,
      name: "新分组",
      color: "blue",
      icon: "folder",
      description: "描述",
      orderIndex: 1,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      repoCount: 0,
      directRepoCount: 0,
      aggregateRepoCount: 0,
    };
    const client = createClientWithMockFetch({
      "groups.create": groupResult,
    });

    const result = await client.createGroup({ name: "新分组", description: "描述" });
    expect(result.id).toBe(2);
    expect(result.name).toBe("新分组");
  });

  it("读取树与聚合成员时校验层级、计数和真实 membership 来源", async () => {
    const tree = [{
      id: 1,
      userId: 1,
      parentId: null,
      name: "根分组",
      color: "blue",
      icon: "folder",
      description: null,
      orderIndex: 0,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      repoCount: 0,
      directRepoCount: 0,
      aggregateRepoCount: 1,
      children: [],
    }];
    const aggregate = {
      group: { ...tree[0], children: undefined },
      members: [{
        repoId: 5,
        repository: {
          id: 5,
          fullName: "owner/repo",
          name: "repo",
          owner: "owner",
          description: null,
          url: "https://github.com/owner/repo",
          stars: 1,
          forks: 0,
          openIssues: 0,
          ...contributionSignals,
          language: "TypeScript",
          license: "MIT",
          licenseStatus: "standard_open_source",
          lastFetchedAt: null,
          starredAt: null,
          note: null,
        },
        memberships: [{
          membershipId: 9,
          groupId: 2,
          groupName: "子分组",
          depth: 1,
          orderIndex: 0,
          isDirect: false,
        }],
      }],
    };
    const client = createClientWithMockFetch({
      "groups.getTree": tree,
      "groups.getAggregateWithMembers": aggregate,
    });

    await expect(client.getGroupTree()).resolves.toEqual(tree);
    const result = await client.getAggregateGroupWithMembers(1);
    expect(result.group.aggregateRepoCount).toBe(1);
    expect(result.members[0].repository).toMatchObject(contributionSignals);
    expect(result.members[0].memberships[0]).toMatchObject({ groupId: 2, isDirect: false });
  });

  it("移动分组和同级重排使用明确的新 mutation", async () => {
    const moved = {
      id: 2,
      userId: 1,
      parentId: 1,
      name: "子分组",
      color: "blue",
      icon: "folder",
      description: null,
      orderIndex: 0,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    };
    const client = createClientWithMockFetch({
      "groups.move": moved,
      "groups.reorderSiblings": { success: true },
    });

    await expect(client.moveGroup(2, 1)).resolves.toMatchObject({ id: 2, parentId: 1 });
    await expect(client.reorderGroupSiblings(1, [3, 2]))
      .resolves.toEqual({ success: true });
  });

  it("createGroup 拒绝空名称", () => {
    const client = createClientWithMockFetch({});
    expect(() => client.createGroup({ name: "" })).toThrow();
  });

  it("addRepoToGroup 调用 mutation 并校验输出", async () => {
    const memberResult = {
      id: 10,
      groupId: 1,
      repoId: 5,
      orderIndex: 0,
      createdAt: "2026-07-01T00:00:00.000Z",
    };
    const client = createClientWithMockFetch({
      "groupMembers.add": memberResult,
    });

    const result = await client.addRepoToGroup(1, 5);
    expect(result.id).toBe(10);
    expect(result.groupId).toBe(1);
    expect(result.repoId).toBe(5);
  });

  it("removeRepoFromGroup 调用 mutation 并校验输出", async () => {
    const client = createClientWithMockFetch({
      "groupMembers.remove": { success: true },
    });

    const result = await client.removeRepoFromGroup(1, 5);
    expect(result).toEqual({ success: true });
  });

  it("startHealthAnalysis 调用 mutation 并校验输出", async () => {
    const client = createClientWithMockFetch({
      startHealthAnalysis: { executionId: "exec-123", deduplicated: false },
    });

    const result = await client.startHealthAnalysis("owner/repo");
    expect(result).toEqual({ executionId: "exec-123", deduplicated: false });
  });

  it("getAnalysisStatus 调用 query 并校验输出", async () => {
    const statusData = {
      executionId: "exec-123",
      status: "running",
      progressPercent: 50,
      currentNode: "analyzing",
      error: null,
      startedAt: "2026-07-28T00:00:00.000Z",
      completedAt: null,
    };
    const client = createClientWithMockFetch({
      getAnalysisStatus: statusData,
    });

    const result = await client.getAnalysisStatus("exec-123");
    expect(result.executionId).toBe("exec-123");
    expect(result.status).toBe("running");
    expect(result.progressPercent).toBe(50);
  });

  it("getHealthReport 调用 query 并校验输出", async () => {
    const reportData = {
      reportId: "report-1",
      reportType: "quick_assessment",
      reportData: { foo: "bar" },
      summary: "测试摘要",
      createdAt: "2026-07-28T00:00:00.000Z",
    };
    const client = createClientWithMockFetch({
      getHealthReport: reportData,
    });

    const result = await client.getHealthReport("exec-123");
    expect(result).not.toBeNull();
    expect(result!.reportId).toBe("report-1");
    expect(result!.summary).toBe("测试摘要");
  });

  it("getHealthReport 返回 null 当报告不存在", async () => {
    const client = createClientWithMockFetch({
      getHealthReport: null,
    });

    const result = await client.getHealthReport("nonexistent");
    expect(result).toBeNull();
  });
});
