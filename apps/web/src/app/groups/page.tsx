/**
 * @package @devscope/web/app/groups
 * @description 分组管理页面
 *
 * 专门用于管理仓库分组的页面，包含分组创建、编辑、搜索等功能。
 */

'use client';

import { type DragEvent, useMemo, useRef, useState } from 'react';
import { skipToken } from '@tanstack/react-query';
import Link from 'next/link';
import { trpc } from '@/lib/trpc';
import { AnimatedBackground } from '@/components/animated-background';
import { GroupTabs } from '@/components/group-tabs';
import { CreateGroupDialog } from '@/components/create-group-dialog';
import { UngroupedSidebar } from '@/components/ungrouped-sidebar-v2';
import { RepositoryCard } from '@/components/repository-card';
import { SortControl, sortRepositories, useSortPreferences } from '@/components/sort-control';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Trash2,
  Edit,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { CreateGroupInput, Repository, RepositoryGroupTreeNode } from '@devscope/shared';
import { getGroupIcon, getGroupColor } from '@/lib/group-config';
import {
  flattenGroupTree,
  getDescendantGroupIds,
  getSiblingGroupIds,
} from '@/lib/group-tree';

function dedupeRepositories<T extends { id: number }>(repos: T[]): T[] {
  return Array.from(new Map(repos.map((repo) => [repo.id, repo])).values());
}

function normalizeRepository(repo: {
  id: number;
  fullName: string;
  name: string;
  owner: string;
  description?: string | null;
  url: string;
  stars?: number | null;
  forks?: number | null;
  priority?: number | null;
  openIssues?: number | null;
  openIssueCount?: Repository['openIssueCount'];
  openPrCount?: Repository['openPrCount'];
  recentMergedPrCount?: Repository['recentMergedPrCount'];
  recentExternalMergedPrCount?: Repository['recentExternalMergedPrCount'];
  aiPolicyFiles?: Repository['aiPolicyFiles'];
  aiPolicyExcerpts?: Repository['aiPolicyExcerpts'];
  latestMergedPrAt?: string | Date | null;
  contributionSignalsFetchedAt?: string | Date | null;
  language?: string | null;
  license?: string | null;
  lastFetchedAt?: string | Date | null;
  starredAt?: string | Date | null;
  note?: string | null;
}): Repository {
  return {
    id: repo.id,
    fullName: repo.fullName,
    name: repo.name,
    owner: repo.owner,
    description: repo.description ?? undefined,
    url: repo.url,
    stars: repo.stars ?? 0,
    forks: repo.forks ?? 0,
    priority: repo.priority ?? 0,
    openIssues: repo.openIssues ?? 0,
    openIssueCount: repo.openIssueCount ?? null,
    openPrCount: repo.openPrCount ?? null,
    recentMergedPrCount: repo.recentMergedPrCount ?? null,
    recentExternalMergedPrCount: repo.recentExternalMergedPrCount ?? null,
    aiPolicyFiles: repo.aiPolicyFiles ?? null,
    aiPolicyExcerpts: repo.aiPolicyExcerpts ?? null,
    latestMergedPrAt: typeof repo.latestMergedPrAt === 'string'
      ? repo.latestMergedPrAt
      : repo.latestMergedPrAt?.toISOString() ?? null,
    contributionSignalsFetchedAt: typeof repo.contributionSignalsFetchedAt === 'string'
      ? repo.contributionSignalsFetchedAt
      : repo.contributionSignalsFetchedAt?.toISOString() ?? null,
    language: repo.language ?? undefined,
    license: repo.license ?? undefined,
    lastFetchedAt:
      typeof repo.lastFetchedAt === 'string'
        ? repo.lastFetchedAt
        : repo.lastFetchedAt?.toISOString(),
    starredAt: typeof repo.starredAt === 'string' ? repo.starredAt : repo.starredAt?.toISOString(),
    note: repo.note ?? undefined,
  };
}

function GroupActivityDigestCard({ groupId }: { groupId: number }) {
  const [days, setDays] = useState(7);
  const [includeSubgroups, setIncludeSubgroups] = useState(true);
  const { data, isPending, error, refetch } = trpc.groups.getActivityDigest.useQuery(
    { groupId, days, includeSubgroups },
    { refetchOnWindowFocus: false },
  );

  return (
    <Card className="mt-6 shadow-none">
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">近期动态简报</h2>
          <div className="flex flex-wrap gap-2">
            <div role="group" aria-label="时间窗" className="flex gap-1">
              {[7, 30].map((value) => (
                <Button key={value} size="sm" variant={days === value ? 'secondary' : 'ghost'}
                  aria-pressed={days === value} onClick={() => setDays(value)}>
                  近 {value} 天
                </Button>
              ))}
            </div>
            <div role="group" aria-label="成员范围" className="flex gap-1">
              {[true, false].map((value) => (
                <Button key={String(value)} size="sm" variant={includeSubgroups === value ? 'secondary' : 'ghost'}
                  aria-pressed={includeSubgroups === value} onClick={() => setIncludeSubgroups(value)}>
                  {value ? '含子分组' : '仅直接成员'}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {isPending && <p role="status" className="text-sm text-muted-foreground">正在加载近期动态…</p>}
        {error && (
          <div className="flex items-center gap-3 text-sm" role="alert">
            <span className="text-destructive">近期动态简报加载失败。</span>
            <Button size="sm" variant="outline" onClick={() => void refetch()}>重试</Button>
          </div>
        )}
        {data && (
          <>
            <dl className="grid grid-cols-2 gap-3 rounded-md bg-muted/40 p-3 sm:grid-cols-4">
              {[
                { label: '覆盖仓库', count: data.summary.repoCount },
                { label: '新发 Release', count: data.summary.releaseCount },
                { label: '活跃仓库', count: data.summary.activeRepoCount },
                { label: '待刷新仓库', count: data.summary.staleRepoCount },
              ].map(({ label, count }) => (
                <div key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="text-base font-semibold tabular-nums">{count}</dd>
                </div>
              ))}
            </dl>

            {data.recentReleases.length > 0 && (
              <div>
                <h3 className="text-sm font-semibold">新发版本</h3>
                <ul className="mt-1 divide-y text-sm">
                  {data.recentReleases.slice(0, 8).map((release) => {
                    const date = release.publishedAt ?? release.createdAt;
                    return (
                      <li key={release.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                        <a href={release.htmlUrl} target="_blank" rel="noopener noreferrer"
                          className="break-all font-medium text-primary hover:underline">{release.tagName}</a>
                        <Link href={`/repository/${release.repoId}`} className="break-all hover:underline">
                          {release.repoFullName}
                        </Link>
                        {release.isPrerelease && <span className="rounded bg-muted px-1.5 text-xs">预发布</span>}
                        <time dateTime={date} title={new Date(date).toLocaleString('zh-CN')}
                          className="text-xs text-muted-foreground">
                          {new Date(date).toLocaleDateString('zh-CN')}{release.publishedAt === null ? ' 创建' : ''}
                        </time>
                        <span className="text-xs text-muted-foreground">
                          {release.sourceGroups.map(({ groupName }) => groupName).join('、')}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                {data.summary.releaseCount > 8 && (
                  <p className="text-xs text-muted-foreground">显示最近 8 条，共 {data.summary.releaseCount} 条。</p>
                )}
              </div>
            )}

            {data.activeRepositories.length > 0 ? (
              <div>
                <h3 id="digest-active-title" className="text-sm font-semibold">活跃仓库</h3>
                <div className="mt-1 overflow-x-auto">
                  <table aria-labelledby="digest-active-title" className="w-full text-left text-sm">
                    <thead className="text-xs text-muted-foreground">
                      <tr className="border-b">
                        <th scope="col" className="py-2 pr-3">仓库</th>
                        <th scope="col" className="py-2 pr-3">发版数 / 最新 tag</th>
                        <th scope="col" className="whitespace-nowrap py-2 pr-3">外部 PR 占比（样本）</th>
                        <th scope="col" className="whitespace-nowrap py-2 pr-3">开放 PR</th>
                        <th scope="col" className="whitespace-nowrap py-2">优先级</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {data.activeRepositories.map((repo) => {
                        const ratio = repo.recentMergedPrCount && repo.recentExternalMergedPrCount !== null
                          ? `${Math.round(100 * repo.recentExternalMergedPrCount / repo.recentMergedPrCount)}%`
                          : '—';
                        return (
                          <tr key={repo.repoId} className="tabular-nums">
                            <td className="py-2 pr-3">
                              <Link href={`/repository/${repo.repoId}`} className="break-all hover:underline">{repo.fullName}</Link>
                            </td>
                            <td className="break-all py-2 pr-3">{repo.releasesInWindowCount} / {repo.latestReleaseTag ?? '—'}</td>
                            <td className="py-2 pr-3">{ratio}</td>
                            <td className="py-2 pr-3">{repo.openPrCount ?? '—'}</td>
                            <td className="py-2">{repo.priority}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">窗口内暂无发版或人工 PR 合入记录。</p>
            )}

            {data.staleRepositories.length > 0 && (
              <details className="rounded-md border bg-muted/30 p-3 text-sm">
                <summary className="cursor-pointer font-medium">
                  有 {data.staleRepositories.length} 个仓库在近 {data.window.days} 天内未刷新采集，动态数据可能滞后
                </summary>
                <ul className="mt-2 space-y-1">
                  {data.staleRepositories.map((repo) => (
                    <li key={repo.repoId} className="flex flex-wrap gap-x-3 gap-y-1">
                      <Link href={`/repository/${repo.repoId}`} className="break-all text-primary hover:underline">{repo.fullName}</Link>
                      <span className="text-xs text-muted-foreground">
                        {repo.lastFetchedAt ? `上次采集 ${new Date(repo.lastFetchedAt).toLocaleDateString('zh-CN')}` : '无采集时间'}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default function GroupsManagementPage() {
  // 分组相关状态
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null);
  const [showCreateGroupDialog, setShowCreateGroupDialog] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [editingGroupDescription, setEditingGroupDescription] = useState('');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [draggingRepo, setDraggingRepo] = useState<Repository | null>(null);
  const [isDropZoneActive, setIsDropZoneActive] = useState(false);
  const [isDropZoneSuccess, setIsDropZoneSuccess] = useState(false);
  const dropEnterCounterRef = useRef(0);
  const { sortBy, order, setSortBy, toggleOrder } = useSortPreferences('stars', 'desc');
  const { groups: { getActivityDigest } } = trpc.useUtils();

  // 获取分组树
  const {
    data: groups = [],
    isLoading: isGroupsLoading,
    error: groupsError,
    refetch: refetchGroups,
  } = trpc.groups.getTree.useQuery(undefined, {
    enabled: true,
    refetchOnWindowFocus: false,
  });

  // 获取未分组仓库
  const {
    data: ungroupedRepos = [],
    error: ungroupedReposError,
    refetch: refetchUngroupedRepos,
  } = trpc.groupsQuery.getUngroupedRepos.useQuery(undefined, {
    enabled: true,
    refetchOnWindowFocus: false,
  });

  // 获取所有仓库
  const {
    data: allRepositories = [],
    isLoading: isRepositoriesLoading,
    error: repositoriesError,
    refetch: refetchRepositories,
  } = trpc.getRepositories.useQuery(undefined, {
    enabled: true,
    refetchOnWindowFocus: false,
  });

  const {
    data: repositoryCount,
    error: repositoryCountError,
    refetch: refetchRepositoryCount,
  } = trpc.getRepositoryCount.useQuery(undefined, {
    enabled: true,
    refetchOnWindowFocus: false,
  });

  const selectedGroupQueryInput =
    selectedGroupId !== null ? { groupId: selectedGroupId } : skipToken;

  const {
    data: selectedGroup,
    isLoading: isSelectedGroupLoading,
    error: selectedGroupError,
    refetch: refetchSelectedGroup,
  } = trpc.groups.getAggregateWithMembers.useQuery(selectedGroupQueryInput, {
      refetchOnWindowFocus: false,
    });

  // 创建分组 mutation
  const createGroupMutation = trpc.groups.create.useMutation({
    onSuccess: () => {
      refetchGroups();
      setShowCreateGroupDialog(false);
    },
  });

  // 删除分组 mutation
  const deleteGroupMutation = trpc.groups.delete.useMutation({
    onSuccess: (_, variables) => {
      refetchGroups();
      if (selectedGroupId === variables.groupId) {
        setSelectedGroupId(null);
      }
      if (editingGroupId === variables.groupId) {
        setEditingGroupId(null);
      }
      void getActivityDigest.invalidate();
    },
  });

  const updateGroupMutation = trpc.groups.update.useMutation({
    onSuccess: async () => {
      await Promise.all([
        refetchGroups(),
        getActivityDigest.invalidate(),
        selectedGroupId !== null ? refetchSelectedGroup() : Promise.resolve(),
      ]);
      setEditingGroupId(null);
    },
  });

  const moveGroupMutation = trpc.groups.move.useMutation({
    onSuccess: async () => {
      await Promise.all([
        refetchGroups(),
        getActivityDigest.invalidate(),
        selectedGroupId !== null ? refetchSelectedGroup() : Promise.resolve(),
      ]);
    },
  });

  const reorderGroupsMutation = trpc.groups.reorderSiblings.useMutation({
    onSuccess: async () => {
      await Promise.all([refetchGroups(), getActivityDigest.invalidate()]);
    },
  });

  // 处理函数
  const addGroupMemberMutation = trpc.groupMembers.add.useMutation({
    onSuccess: async () => {
      await Promise.all([
        refetchGroups(),
        refetchUngroupedRepos(),
        getActivityDigest.invalidate(),
        selectedGroupId !== null ? refetchSelectedGroup() : Promise.resolve(),
      ]);
    },
  });

  const removeGroupMemberMutation = trpc.groupMembers.remove.useMutation({
    onSuccess: async () => {
      await Promise.all([
        refetchGroups(),
        refetchUngroupedRepos(),
        getActivityDigest.invalidate(),
        selectedGroupId !== null ? refetchSelectedGroup() : Promise.resolve(),
      ]);
    },
  });

  const uniqueAllRepositories = useMemo<Repository[]>(
    () => dedupeRepositories(allRepositories.map(normalizeRepository)),
    [allRepositories]
  );

  const uniqueUngroupedRepos = useMemo<Repository[]>(
    () => dedupeRepositories(ungroupedRepos.map(normalizeRepository)),
    [ungroupedRepos]
  );
  const flatGroups = useMemo(() => flattenGroupTree(groups), [groups]);
  const groupById = useMemo(
    () => new Map(flatGroups.map(({ group }) => [group.id, group])),
    [flatGroups],
  );

  const selectedGroupRepositories = useMemo<Repository[]>(() => {
    if (!selectedGroup) {
      return [];
    }

    return dedupeRepositories(
      selectedGroup.members.map((member) => normalizeRepository(member.repository))
    );
  }, [selectedGroup]);

  const resolvedDisplayRepos: Repository[] =
    selectedGroupId !== null ? selectedGroupRepositories : uniqueAllRepositories;
  const sortedDisplayRepos = useMemo(
    () => sortRepositories(resolvedDisplayRepos, sortBy, order),
    [resolvedDisplayRepos, sortBy, order]
  );
  const totalRepoCount = repositoryCount?.count ?? uniqueAllRepositories.length;
  const ungroupedRepoCount = uniqueUngroupedRepos.length;
  const groupedRepoCount = Math.max(0, totalRepoCount - ungroupedRepoCount);

  const resetDropZone = () => {
    dropEnterCounterRef.current = 0;
    setIsDropZoneActive(false);
  };

  const handleRepoDragStart = (repo: Repository) => {
    setDraggingRepo(repo);
    setIsSidebarOpen(true);
    setIsDropZoneSuccess(false);
  };

  const handleRepoDragEnd = () => {
    setDraggingRepo(null);
    resetDropZone();
  };

  const handleDropZoneDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingRepo || selectedGroupId === null) {
      return;
    }

    event.preventDefault();
    dropEnterCounterRef.current += 1;
    setIsDropZoneActive(true);
  };

  const handleDropZoneDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingRepo || selectedGroupId === null) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';

    if (!isDropZoneActive) {
      setIsDropZoneActive(true);
    }
  };

  const handleDropZoneDragLeave = () => {
    if (!draggingRepo || selectedGroupId === null) {
      return;
    }

    dropEnterCounterRef.current = Math.max(0, dropEnterCounterRef.current - 1);
    if (dropEnterCounterRef.current === 0) {
      setIsDropZoneActive(false);
    }
  };

  const handleDropToSelectedGroup = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();

    if (!draggingRepo || selectedGroupId === null || addGroupMemberMutation.isPending) {
      resetDropZone();
      return;
    }

    try {
      await addGroupMemberMutation.mutateAsync({
        groupId: selectedGroupId,
        repoId: draggingRepo.id,
      });

      setIsDropZoneSuccess(true);
      window.setTimeout(() => {
        setIsDropZoneSuccess(false);
      }, 800);
    } catch (error) {
      console.error('Failed to add repo to group:', error);
    } finally {
      setDraggingRepo(null);
      resetDropZone();
    }
  };

  const handleSelectAll = () => {
    setSelectedGroupId(null);
  };

  const handleSelectGroup = (group: RepositoryGroupTreeNode) => {
    setSelectedGroupId(group.id);
  };

  const handleViewDetails = (id: number) => {
    window.location.href = `/repository/${id}`;
  };

  const handleCreateGroup = (input: CreateGroupInput) => {
    createGroupMutation.mutate(input);
  };

  const handleDeleteGroup = (groupId: number, groupName: string) => {
    if (!confirm(`确定要删除分组"${groupName}"吗？此操作不会删除仓库，只会删除分组。`)) {
      return;
    }
    deleteGroupMutation.mutate({ groupId, confirm: true });
  };

  const handleStartEditing = (group: RepositoryGroupTreeNode) => {
    setEditingGroupId(group.id);
    setEditingGroupName(group.name);
    setEditingGroupDescription(group.description ?? '');
  };

  const handleCancelEditing = () => {
    setEditingGroupId(null);
    setEditingGroupName('');
    setEditingGroupDescription('');
  };

  const handleSaveEditing = () => {
    if (editingGroupId === null || !editingGroupName.trim()) {
      return;
    }

    updateGroupMutation.mutate({
      groupId: editingGroupId,
      name: editingGroupName.trim(),
      description: editingGroupDescription.trim(),
    });
  };

  const handleMoveGroup = (groupId: number, parentValue: string) => {
    moveGroupMutation.mutate({
      groupId,
      parentId: parentValue === 'root' ? null : Number(parentValue),
    });
  };

  const handleReorderGroup = (
    group: RepositoryGroupTreeNode,
    direction: -1 | 1,
  ) => {
    const siblings = getSiblingGroupIds(groups, group.parentId);
    const currentIndex = siblings.indexOf(group.id);
    const targetIndex = currentIndex + direction;
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= siblings.length) return;
    const reordered = [...siblings];
    [reordered[currentIndex], reordered[targetIndex]] = [
      reordered[targetIndex],
      reordered[currentIndex],
    ];
    reorderGroupsMutation.mutate({ parentId: group.parentId, groupIds: reordered });
  };

  const handleRemoveMembership = (groupId: number, repoId: number, groupName: string) => {
    if (!confirm(`确定要从分组“${groupName}”移除这个仓库吗？`)) return;
    removeGroupMemberMutation.mutate({ groupId, repoId });
  };

  const handleRetry = () => {
    void Promise.all([
      refetchGroups(),
      refetchUngroupedRepos(),
      refetchRepositories(),
      refetchRepositoryCount(),
      selectedGroupId !== null ? refetchSelectedGroup() : Promise.resolve(),
    ]);
  };

  // 过滤分组
  const filteredGroups = searchQuery
    ? flatGroups.filter(({ group }) => group.name.toLowerCase().includes(searchQuery.toLowerCase()))
    : flatGroups;
  const pageError = groupsError ?? ungroupedReposError ?? repositoriesError ?? selectedGroupError ?? repositoryCountError;
  const mutationError = createGroupMutation.error
    ?? deleteGroupMutation.error
    ?? moveGroupMutation.error
    ?? reorderGroupsMutation.error
    ?? addGroupMemberMutation.error
    ?? removeGroupMemberMutation.error;
  const isPageLoading = isGroupsLoading
    || isRepositoriesLoading
    || (selectedGroupId !== null && isSelectedGroupLoading);

  return (
    <main className="min-h-screen">
      <AnimatedBackground />

      <div className={isSidebarOpen ? 'lg:pr-[380px]' : undefined}>
        <div className="container mx-auto max-w-7xl px-4 py-6 sm:py-8">
          <header className="command-page-header flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <p className="command-kicker">集合编排</p>
              <h1 className="text-2xl font-semibold tracking-tight">分组管理</h1>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                整理仓库集合，选择分组后可从右侧拖入未分组仓库。
              </p>
            </div>
            <Button onClick={() => setShowCreateGroupDialog(true)}>
              <Plus />
              新建分组
            </Button>
          </header>

          <div className="mt-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="relative w-full max-w-md">
              <label htmlFor="group-search" className="sr-only">
                搜索分组
              </label>
              <Search
                aria-hidden="true"
                className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                id="group-search"
                type="search"
                placeholder="搜索分组"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="pl-9 pr-10"
              />
              {searchQuery && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="清空分组搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-1 top-1/2 h-8 w-8 -translate-y-1/2"
                >
                  <X />
                </Button>
              )}
            </div>

            <dl className="telemetry-strip grid grid-cols-3 text-sm">
              {[
                ['分组', flatGroups.length],
                ['已分组', groupedRepoCount],
                ['未分组', ungroupedRepoCount],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0 border-r px-4 py-2.5 last:border-r-0">
                  <dt className="truncate text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-0.5 text-lg font-semibold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          {pageError && (
            <div
              role="alert"
              className="mt-6 flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <p className="text-sm font-medium text-destructive">分组数据加载失败</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  请确认本地 API 与数据库已启动，然后重试。
                </p>
              </div>
              <Button variant="outline" size="sm" onClick={handleRetry}>
                <RefreshCw />
                重新加载
              </Button>
            </div>
          )}

          {mutationError && (
            <div role="alert" className="mb-6 rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
              操作失败：{mutationError.message}
            </div>
          )}

          <div className="mt-6 border-b pb-4">
            <GroupTabs
              groups={groups}
              selectedGroupId={selectedGroupId}
              totalRepoCount={totalRepoCount}
              onSelectAll={handleSelectAll}
              onSelectGroup={handleSelectGroup}
              onCreateGroup={() => setShowCreateGroupDialog(true)}
            />
          </div>

          {selectedGroupId !== null && <GroupActivityDigestCard groupId={selectedGroupId} />}

          <section
            aria-labelledby="repository-section-title"
            onDragEnter={handleDropZoneDragEnter}
            onDragOver={handleDropZoneDragOver}
            onDragLeave={handleDropZoneDragLeave}
            onDrop={handleDropToSelectedGroup}
            className={`mt-6 rounded-lg border p-4 transition-colors duration-200 sm:p-5 ${
              selectedGroupId !== null && isDropZoneActive
                ? 'border-primary bg-primary/5'
                : selectedGroupId !== null && isDropZoneSuccess
                  ? 'border-success/40 bg-success/10'
                  : draggingRepo && selectedGroupId !== null
                    ? 'border-primary/30 bg-card'
                    : 'border-transparent px-0 sm:px-0'
            }`}
          >
            <div className="mb-4 flex flex-col items-stretch gap-4 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h2 id="repository-section-title" className="text-lg font-semibold">
                  {selectedGroupId !== null ? (selectedGroup?.group.name ?? '分组仓库') : '全部仓库'}
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  当前显示 {sortedDisplayRepos.length} 个唯一仓库
                </p>
                {draggingRepo && (
                  <p className="mt-2 text-sm text-primary" aria-live="polite">
                    {selectedGroupId === null
                      ? '先选择一个分组，再拖入未分组仓库。'
                      : isDropZoneActive
                        ? `释放后把 ${draggingRepo.owner}/${draggingRepo.name} 加入当前分组。`
                        : `把 ${draggingRepo.owner}/${draggingRepo.name} 拖入此区域。`}
                  </p>
                )}
              </div>
              <SortControl
                value={sortBy}
                order={order}
                onSortChange={setSortBy}
                onOrderToggle={toggleOrder}
              />
            </div>

            {isPageLoading ? (
              <div className="grid gap-3 md:grid-cols-2" aria-label="正在加载仓库">
                {[0, 1].map((item) => (
                  <div key={item} className="h-36 animate-pulse-soft rounded-lg border bg-muted/40" />
                ))}
              </div>
            ) : sortedDisplayRepos.length === 0 ? (
              <Card className="border-dashed shadow-none">
                <CardContent className="py-10 text-center">
                  <FolderOpen className="mx-auto h-8 w-8 text-muted-foreground" />
                  <p className="mt-3 text-sm font-medium">
                    {selectedGroupId !== null ? '这个分组及后代还没有仓库' : '还没有可展示的仓库'}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {selectedGroupId !== null
                      ? '展开右侧未分组列表，把仓库直接加入当前分组。'
                      : '先从仓库工作区采集仓库。'}
                  </p>
                </CardContent>
              </Card>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {sortedDisplayRepos.map((repo) => {
                  const aggregateMember = selectedGroup?.members.find(
                    (member) => member.repoId === repo.id,
                  );
                  const sourceGroups = aggregateMember?.memberships.flatMap((membership) => {
                    const group = groupById.get(membership.groupId);
                    return group ? [group] : [];
                  }) ?? [];

                  return (
                    <div key={repo.id} className="min-w-0">
                      <RepositoryCard
                        repository={repo}
                        onViewDetails={handleViewDetails}
                        groups={sourceGroups}
                      />
                      {aggregateMember && aggregateMember.memberships.length > 0 && (
                        <div className="mx-2 flex flex-wrap items-center gap-2 rounded-b-md border border-t-0 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                          <span>直接归属：</span>
                          {aggregateMember.memberships.map((membership) => (
                            <span
                              key={membership.membershipId}
                              className="inline-flex items-center gap-1 rounded border bg-background px-2 py-1"
                            >
                              {membership.groupName}
                              <button
                                type="button"
                                onClick={() => handleRemoveMembership(
                                  membership.groupId,
                                  repo.id,
                                  membership.groupName,
                                )}
                                disabled={removeGroupMemberMutation.isPending}
                                className="rounded text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                aria-label={`从分组 ${membership.groupName} 移除 ${repo.fullName}`}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section aria-labelledby="group-settings-title" className="mt-10">
            <div className="mb-4 flex items-end justify-between gap-4">
              <div>
                <h2 id="group-settings-title" className="text-lg font-semibold">
                  分组设置
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  修改分组名称与说明，或选择分组继续整理仓库。
                </p>
              </div>
              <span className="text-sm tabular-nums text-muted-foreground">
                {filteredGroups.length} 个
              </span>
            </div>

            {isGroupsLoading ? (
              <div className="h-24 animate-pulse-soft rounded-lg border bg-muted/40" />
            ) : filteredGroups.length === 0 ? (
              <div className="rounded-lg border border-dashed px-4 py-10 text-center">
                <FolderOpen className="mx-auto h-8 w-8 text-muted-foreground" />
                <p className="mt-3 text-sm font-medium">
                  {searchQuery ? '未找到匹配的分组' : '还没有创建分组'}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {searchQuery ? '尝试缩短关键词。' : '创建分组后，可在这里维护名称和说明。'}
                </p>
              </div>
            ) : (
              <div className="command-surface divide-y overflow-hidden">
                {filteredGroups.map(({ group, depth }) => {
                  const colorConfig = getGroupColor(group.color);
                  const IconComponent = getGroupIcon(group.icon).icon;
                  const isEditing = editingGroupId === group.id;
                  const isSelected = selectedGroupId === group.id;
                  const siblingIds = getSiblingGroupIds(groups, group.parentId);
                  const siblingIndex = siblingIds.indexOf(group.id);
                  const invalidParentIds = getDescendantGroupIds(group);
                  invalidParentIds.add(group.id);

                  return (
                    <div
                      key={group.id}
                      className={`p-4 transition-colors ${isSelected ? 'bg-primary/5' : ''}`}
                      style={{ paddingLeft: `${depth * 20 + 16}px` }}
                    >
                      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md ${colorConfig.bg} ${colorConfig.text}`}
                        >
                          <IconComponent className="h-4 w-4" />
                        </div>

                        {isEditing ? (
                          <div className="min-w-0 flex-1 space-y-3">
                            <div className="grid gap-3 sm:grid-cols-2">
                              <div>
                                <label
                                  htmlFor={`group-name-${group.id}`}
                                  className="mb-1.5 block text-xs font-medium text-muted-foreground"
                                >
                                  分组名称
                                </label>
                                <Input
                                  id={`group-name-${group.id}`}
                                  value={editingGroupName}
                                  onChange={(event) => setEditingGroupName(event.target.value)}
                                  maxLength={50}
                                  autoFocus
                                />
                              </div>
                              <div>
                                <label
                                  htmlFor={`group-description-${group.id}`}
                                  className="mb-1.5 block text-xs font-medium text-muted-foreground"
                                >
                                  分组说明
                                </label>
                                <Input
                                  id={`group-description-${group.id}`}
                                  value={editingGroupDescription}
                                  onChange={(event) =>
                                    setEditingGroupDescription(event.target.value)
                                  }
                                  placeholder="可选"
                                />
                              </div>
                            </div>
                            {updateGroupMutation.error && (
                              <p role="alert" className="text-sm text-destructive">
                                保存失败：{updateGroupMutation.error.message}
                              </p>
                            )}
                            <div className="flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                onClick={handleSaveEditing}
                                disabled={!editingGroupName.trim() || updateGroupMutation.isPending}
                              >
                                <Check />
                                {updateGroupMutation.isPending ? '保存中' : '保存'}
                              </Button>
                              <Button variant="ghost" size="sm" onClick={handleCancelEditing}>
                                取消
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <h3 className="font-medium">{group.name}</h3>
                                {isSelected && (
                                  <span className="rounded bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                    当前分组
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 text-sm text-muted-foreground">
                                {group.description || '暂无说明'}
                              </p>
                              <p className="mt-2 text-xs tabular-nums text-muted-foreground">
                                直接 {group.directRepoCount} 个 · 含后代 {group.aggregateRepoCount} 个
                              </p>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                              <label htmlFor={`group-parent-${group.id}`} className="sr-only">
                                移动分组 {group.name} 到
                              </label>
                              <select
                                id={`group-parent-${group.id}`}
                                value={group.parentId ?? 'root'}
                                onChange={(event) => handleMoveGroup(group.id, event.target.value)}
                                disabled={moveGroupMutation.isPending}
                                className="h-9 max-w-44 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <option value="root">根级分组</option>
                                {flatGroups.map(({ group: parent, depth: parentDepth }) => (
                                  <option
                                    key={parent.id}
                                    value={parent.id}
                                    disabled={invalidParentIds.has(parent.id)}
                                  >
                                    {`${'— '.repeat(parentDepth)}${parent.name}`}
                                  </option>
                                ))}
                              </select>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleReorderGroup(group, -1)}
                                disabled={siblingIndex <= 0 || reorderGroupsMutation.isPending}
                                aria-label={`上移分组 ${group.name}`}
                              >
                                <ArrowUp />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleReorderGroup(group, 1)}
                                disabled={siblingIndex < 0
                                  || siblingIndex >= siblingIds.length - 1
                                  || reorderGroupsMutation.isPending}
                                aria-label={`下移分组 ${group.name}`}
                              >
                                <ArrowDown />
                              </Button>
                              {!isSelected && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => handleSelectGroup(group)}
                                >
                                  选择分组
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleStartEditing(group)}
                                aria-label={`编辑分组 ${group.name}`}
                              >
                                <Edit />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleDeleteGroup(group.id, group.name)}
                                disabled={deleteGroupMutation.isPending || group.children.length > 0}
                                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                aria-label={`删除分组 ${group.name}`}
                                title={group.children.length > 0 ? '请先移动或删除子分组' : undefined}
                              >
                                <Trash2 />
                              </Button>
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <CreateGroupDialog
            open={showCreateGroupDialog}
            onOpenChange={setShowCreateGroupDialog}
            onCreate={handleCreateGroup}
            groups={groups}
            defaultParentId={selectedGroupId}
          />
        </div>

        <UngroupedSidebar
          ungroupedRepos={uniqueUngroupedRepos}
          onViewDetails={handleViewDetails}
          isOpen={isSidebarOpen}
          onOpenChange={setIsSidebarOpen}
          draggingRepoId={draggingRepo?.id ?? null}
          onRepoDragStart={handleRepoDragStart}
          onRepoDragEnd={handleRepoDragEnd}
        />
      </div>
    </main>
  );
}
