import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { DevScopeClient } from "@devscope/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDevScopeMcpServer } from "./server";

function createStubClient(): DevScopeClient {
  return {
    health: vi.fn().mockResolvedValue({ status: "ok", timestamp: "2026-07-16T00:00:00.000Z" }),
    listRepositories: vi.fn().mockResolvedValue([]),
    getRepository: vi.fn(),
    getRepositoryReleases: vi.fn().mockResolvedValue([]),
    updateRepoPriority: vi.fn(),
    getRepositoryDeleteImpact: vi.fn(),
    archiveRepository: vi.fn().mockResolvedValue({ success: true, repoId: 1, isArchived: true, repositoryDeleted: false }),
    unarchiveRepository: vi.fn().mockResolvedValue({ success: true, repoId: 1, isArchived: false, repositoryDeleted: false }),
    deleteRepository: vi.fn().mockResolvedValue({ success: true, repoId: 1, isArchived: false, repositoryDeleted: true }),
    collectRepository: vi.fn(),
    getEmbeddingStatus: vi.fn(),
    semanticSearch: vi.fn(),
    listGroups: vi.fn().mockResolvedValue([]),
    getGroupTree: vi.fn().mockResolvedValue([]),
    updateRepoNote: vi.fn().mockResolvedValue({ success: true }),
    getGroupWithMembers: vi.fn(),
    getAggregateGroupWithMembers: vi.fn(),
    getGroupActivityDigest: vi.fn(),
    createGroup: vi.fn(),
    updateGroup: vi.fn(),
    deleteGroup: vi.fn().mockResolvedValue({ success: true }),
    moveGroup: vi.fn(),
    reorderGroupSiblings: vi.fn().mockResolvedValue({ success: true }),
    addRepoToGroup: vi.fn(),
    removeRepoFromGroup: vi.fn().mockResolvedValue({ success: true }),
    startHealthAnalysis: vi.fn(),
    getAnalysisStatus: vi.fn(),
    getHealthReport: vi.fn(),
    listExternalResources: vi.fn().mockResolvedValue([]),
    getExternalResource: vi.fn(),
    saveExternalResource: vi.fn(),
    updateExternalResource: vi.fn(),
    removeExternalResource: vi.fn().mockResolvedValue({ success: true }),
    requestExternalResourceContent: vi.fn(),
    enableExternalResourceContent: vi.fn(),
    getExternalResourceContentStatus: vi.fn(),
    readExternalResourceContent: vi.fn(),
    listExternalResourceGroups: vi.fn().mockResolvedValue([]),
    createExternalResourceGroup: vi.fn(),
    getExternalResourceGroupMembers: vi.fn().mockResolvedValue([]),
    addExternalResourceToGroup: vi.fn(),
    removeExternalResourceFromGroup: vi.fn().mockResolvedValue({ success: true }),
  };
}

const openServers: Array<{ close(): Promise<void> }> = [];
const openClients: Array<{ close(): Promise<void> }> = [];

async function createConnectedPair(devScopeClient: DevScopeClient) {
  const server = createDevScopeMcpServer(devScopeClient);
  const client = new Client({ name: "devscope-test", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  openServers.push(server);
  openClients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.allSettled([
    ...openClients.splice(0).map((client) => client.close()),
    ...openServers.splice(0).map((server) => server.close()),
  ]);
});

describe("DevScope MCP Server", () => {
  it("注册全部 42 个工具", async () => {
    const client = await createConnectedPair(createStubClient());
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "devscope_health",
      "devscope_list_repositories",
      "devscope_get_repository",
      "devscope_update_repo_priority",
      "devscope_get_repository_releases",
      "devscope_get_repository_delete_impact",
      "devscope_archive_repository",
      "devscope_unarchive_repository",
      "devscope_delete_repository",
      "devscope_collect_repository",
      "devscope_get_embedding_status",
      "devscope_semantic_search",
      "devscope_list_groups",
      "devscope_get_group_tree",
      "devscope_update_repo_note",
      "devscope_get_group_members",
      "devscope_get_aggregate_group_members",
      "devscope_get_group_activity_digest",
      "devscope_create_group",
      "devscope_move_group",
      "devscope_update_group",
      "devscope_delete_group",
      "devscope_reorder_group_siblings",
      "devscope_add_repo_to_group",
      "devscope_remove_repo_from_group",
      "devscope_list_external_resources",
      "devscope_save_external_resource",
      "devscope_get_external_resource",
      "devscope_request_external_resource_content",
      "devscope_enable_external_resource_content",
      "devscope_get_external_resource_content_status",
      "devscope_read_external_resource_content",
      "devscope_update_external_resource",
      "devscope_remove_external_resource",
      "devscope_list_external_resource_groups",
      "devscope_create_external_resource_group",
      "devscope_get_external_resource_group_members",
      "devscope_add_external_resource_to_group",
      "devscope_remove_external_resource_from_group",
      "devscope_start_health_analysis",
      "devscope_get_analysis_status",
      "devscope_get_health_report",
    ]);
    expect(result.tools.find(({ name }) => name === "devscope_update_repo_priority")?.annotations).toEqual({
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(result.tools.find(({ name }) => name === "devscope_get_repository_releases")?.annotations)
      .toMatchObject({ readOnlyHint: true });
    expect(result.tools.find(({ name }) => name === "devscope_get_group_activity_digest")).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: { properties: {
        days: { minimum: 1, maximum: 90, default: 7 },
        includeSubgroups: { default: true },
      } },
    });
    expect(result.tools.find(({ name }) => name === "devscope_list_repositories")?.inputSchema.properties)
      .toMatchObject({
        includeSubgroups: { default: true }, sortBy: { default: "stars" }, sortOrder: { default: "desc" },
        minExternalPrRatio: { minimum: 0, maximum: 1 },
      });
  });

  it("passes digest defaults and explicit scope through the shared MCP tool", async () => {
    const devScopeClient = createStubClient();
    const digest = { recentReleases: [{ id: "9007199254740993" }] };
    vi.mocked(devScopeClient.getGroupActivityDigest).mockResolvedValue(
      digest as Awaited<ReturnType<DevScopeClient["getGroupActivityDigest"]>>,
    );
    const client = await createConnectedPair(devScopeClient);
    const name = "devscope_get_group_activity_digest";
    const result = await client.callTool({ name, arguments: { groupId: 4 } }, CallToolResultSchema);
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(digest, null, 2) }]);
    await client.callTool({ name, arguments: { groupId: 4, days: 90, includeSubgroups: false } }, CallToolResultSchema);
    const invalid = await client.callTool({ name, arguments: { groupId: 4, days: 91 } }, CallToolResultSchema);
    expect(invalid.isError).toBe(true);
    expect(devScopeClient.getGroupActivityDigest).toHaveBeenCalledTimes(2);
    expect(devScopeClient.getGroupActivityDigest).toHaveBeenNthCalledWith(1, { groupId: 4, days: 7, includeSubgroups: true });
    expect(devScopeClient.getGroupActivityDigest).toHaveBeenNthCalledWith(2, { groupId: 4, days: 90, includeSubgroups: false });
  });

  it("validates and dispatches repository filters, release queries, and priority updates", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.updateRepoPriority).mockResolvedValue({ success: true, repoId: 7, priority: 9 });
    const client = await createConnectedPair(devScopeClient);
    const filters = {
      groupId: 2, includeSubgroups: false, search: "name", language: "Rust", licenseStatus: "unknown",
      minPriority: 0, maxOpenPrs: 0, minExternalPrRatio: 0.5, hasAiPolicyFile: "AGENTS.md",
      sortBy: "latestMergedPrAt", sortOrder: "asc",
    };
    const list = await client.callTool({ name: "devscope_list_repositories", arguments: filters }, CallToolResultSchema);
    expect(list.isError).not.toBe(true);
    expect(devScopeClient.listRepositories).toHaveBeenCalledWith({ ...filters, limit: 50, offset: 0 });
    const release = await client.callTool({
      name: "devscope_get_repository_releases", arguments: { repoId: 7 },
    }, CallToolResultSchema);
    expect(release.isError).not.toBe(true);
    expect(devScopeClient.getRepositoryReleases).toHaveBeenCalledWith(7, 10);
    const update = await client.callTool({
      name: "devscope_update_repo_priority", arguments: { repoId: 7, priority: 9 },
    }, CallToolResultSchema);
    expect(update.isError).not.toBe(true);
    expect(devScopeClient.updateRepoPriority).toHaveBeenCalledWith(7, 9);
    const invalid = await client.callTool({
      name: "devscope_update_repo_priority", arguments: { repoId: 7, priority: 9.5 },
    }, CallToolResultSchema);
    expect(invalid.isError).toBe(true);
    expect(devScopeClient.updateRepoPriority).toHaveBeenCalledOnce();
  });

  it("通过 MCP 调用统一 Client", async () => {
    const devScopeClient = createStubClient();
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool(
      { name: "devscope_health", arguments: {} },
      CallToolResultSchema,
    );

    expect(devScopeClient.health).toHaveBeenCalledOnce();
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify(
          { status: "ok", timestamp: "2026-07-16T00:00:00.000Z" },
          null,
          2,
        ),
      },
    ]);
  });

  it("returns contribution signals from existing repository tools", async () => {
    const devScopeClient = createStubClient();
    const repo = {
      id: 1, fullName: "owner/repo", name: "repo", owner: "owner",
      url: "https://github.com/owner/repo", stars: 1, forks: 0, openIssues: 2,
      licenseStatus: "unknown" as const,
      openIssueCount: 0,
      openPrCount: 2,
      recentMergedPrCount: 5,
      recentExternalMergedPrCount: 1,
      latestMergedPrAt: "2026-08-18T00:00:00.000Z",
      aiPolicyFiles: ["AGENTS.md"],
      aiPolicyExcerpts: [{ path: "AGENTS.md", excerpt: "Review AI patches." }],
      contributionSignalsFetchedAt: "2026-08-19T00:00:00.000Z",
    };
    const detail = {
      ...repo,
      createdAt: "2026-01-01T00:00:00.000Z",
      chunkStats: { total: 0, readme: 0, issues: 0, commits: 0 },
    };
    vi.mocked(devScopeClient.listRepositories).mockResolvedValue([repo]);
    vi.mocked(devScopeClient.getRepository).mockResolvedValue(detail);
    const client = await createConnectedPair(devScopeClient);
    for (const [name, args, result] of [
      ["devscope_list_repositories", {}, [repo]],
      ["devscope_get_repository", { repoId: 1 }, detail],
    ] as const) {
      expect(await client.callTool({ name, arguments: args }, CallToolResultSchema)).toMatchObject({
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    }
  });

  it("通过 MCP 显式请求并读取外部资源正文", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.requestExternalResourceContent).mockResolvedValue({ resourceId: 9, status: "pending", error: null, fetchedAt: null });
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool({ name: "devscope_request_external_resource_content", arguments: { resourceId: 9 } }, CallToolResultSchema);

    expect(devScopeClient.requestExternalResourceContent).toHaveBeenCalledWith(9);
    expect(result.isError).not.toBe(true);
  });

  it("通过 MCP 显式启用外部资源正文采集", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.enableExternalResourceContent).mockResolvedValue({ resourceId: 9, ingestionMode: "content", status: "not_requested", error: null, fetchedAt: null });
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool({ name: "devscope_enable_external_resource_content", arguments: { resourceId: 9 } }, CallToolResultSchema);
    expect(devScopeClient.enableExternalResourceContent).toHaveBeenCalledWith(9);
    expect(result.isError).not.toBe(true);
  });

  it("将 Client 错误转换成 MCP 工具错误", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.getRepository).mockRejectedValue(new Error("仓库不存在"));
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool(
      {
        name: "devscope_get_repository",
        arguments: { repoId: 404 },
      },
      CallToolResultSchema,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "仓库不存在" }]);
  });

  it("通过 MCP 调用 startHealthAnalysis", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.startHealthAnalysis).mockResolvedValue({
      executionId: "exec-mcp-1",
      deduplicated: false,
    });
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool(
      { name: "devscope_start_health_analysis", arguments: { repoFullName: "owner/repo" } },
      CallToolResultSchema,
    );

    expect(devScopeClient.startHealthAnalysis).toHaveBeenCalledWith("owner/repo");
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual({
      executionId: "exec-mcp-1",
      deduplicated: false,
    });
  });

  it("通过 MCP 调用 updateRepoNote", async () => {
    const devScopeClient = createStubClient();
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool(
      { name: "devscope_update_repo_note", arguments: { repoId: 1, note: "测试" } },
      CallToolResultSchema,
    );

    expect(devScopeClient.updateRepoNote).toHaveBeenCalledWith(1, "测试");
    expect(result.isError).not.toBe(true);
  });

  it("通过 MCP 调用仓库删除预检、归档和显式确认删除", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.getRepositoryDeleteImpact).mockResolvedValue({
      repoId: 1, groupMemberships: 0, chunks: 2, releases: 0,
      hackernewsItems: 0, relationships: 0, technologyStacks: 0, otherWatchers: 0,
    });
    const client = await createConnectedPair(devScopeClient);

    await client.callTool({ name: "devscope_get_repository_delete_impact", arguments: { repoId: 1 } }, CallToolResultSchema);
    await client.callTool({ name: "devscope_archive_repository", arguments: { repoId: 1 } }, CallToolResultSchema);
    await client.callTool({ name: "devscope_delete_repository", arguments: { repoId: 1, confirm: true } }, CallToolResultSchema);

    expect(devScopeClient.getRepositoryDeleteImpact).toHaveBeenCalledWith(1);
    expect(devScopeClient.archiveRepository).toHaveBeenCalledWith(1);
    expect(devScopeClient.deleteRepository).toHaveBeenCalledWith(1, true);
  });

  it("转发外部资源保存字段并复用 URL/metadata 校验", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.saveExternalResource).mockResolvedValue({ ok: true } as never);
    const client = await createConnectedPair(devScopeClient);
    const result = await client.callTool({
      name: "devscope_save_external_resource",
      arguments: {
        url: "https://example.com/article",
        resourceType: "article",
        siteName: "Example",
        author: "Ada",
        publishedAt: "2026-08-28T00:00:00.000Z",
        metadata: { source: "test" },
        tags: ["design"],
      },
    }, CallToolResultSchema);

    expect(devScopeClient.saveExternalResource).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://example.com/article",
      siteName: "Example",
      author: "Ada",
      metadata: { source: "test" },
      tags: ["design"],
    }));
    expect(result.isError).not.toBe(true);
  });

  it("通过 MCP 调用树读取、聚合成员、移动和同级重排", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.getAggregateGroupWithMembers).mockResolvedValue({
      group: {
        id: 1,
        userId: 1,
        parentId: null,
        name: "根",
        color: "blue",
        icon: "folder",
        description: null,
        orderIndex: 0,
        createdAt: "2026-07-28T00:00:00.000Z",
        updatedAt: "2026-07-28T00:00:00.000Z",
        repoCount: 0,
        directRepoCount: 0,
        aggregateRepoCount: 0,
      },
      members: [],
    });
    vi.mocked(devScopeClient.moveGroup).mockResolvedValue({
      id: 2,
      userId: 1,
      parentId: 1,
      name: "子",
      color: "blue",
      icon: "folder",
      description: null,
      orderIndex: 0,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    });
    const client = await createConnectedPair(devScopeClient);

    await client.callTool({ name: "devscope_get_group_tree", arguments: {} }, CallToolResultSchema);
    await client.callTool({
      name: "devscope_get_aggregate_group_members",
      arguments: { groupId: 1 },
    }, CallToolResultSchema);
    await client.callTool({
      name: "devscope_move_group",
      arguments: { groupId: 2, parentId: 1 },
    }, CallToolResultSchema);
    await client.callTool({
      name: "devscope_reorder_group_siblings",
      arguments: { parentId: 1, groupIds: [3, 2] },
    }, CallToolResultSchema);

    expect(devScopeClient.getGroupTree).toHaveBeenCalledOnce();
    expect(devScopeClient.getAggregateGroupWithMembers).toHaveBeenCalledWith(1);
    expect(devScopeClient.moveGroup).toHaveBeenCalledWith(2, 1);
    expect(devScopeClient.reorderGroupSiblings).toHaveBeenCalledWith(1, [3, 2]);
  });

  it("通过 MCP 调用分组更新和显式确认删除", async () => {
    const devScopeClient = createStubClient();
    vi.mocked(devScopeClient.updateGroup).mockResolvedValue({
      id: 2,
      userId: 1,
      parentId: null,
      name: "新名称",
      color: "green",
      icon: "folder",
      description: null,
      orderIndex: 0,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    });
    const client = await createConnectedPair(devScopeClient);

    await client.callTool({
      name: "devscope_update_group",
      arguments: { groupId: 2, name: "新名称", color: "green" },
    }, CallToolResultSchema);
    await client.callTool({
      name: "devscope_delete_group",
      arguments: { groupId: 2, confirm: true },
    }, CallToolResultSchema);

    expect(devScopeClient.updateGroup).toHaveBeenCalledWith({
      groupId: 2,
      name: "新名称",
      color: "green",
    });
    expect(devScopeClient.deleteGroup).toHaveBeenCalledWith(2, true);
  });
});
