'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { CreateGroupInput, Repository, RepositoryLicenseStatus } from '@devscope/shared';
import { trpc } from '@/lib/trpc';
import { RepositoryCard } from '@/components/repository-card';
import { CollectForm } from '@/components/collect-form';
import { FollowingList } from '@/components/following-list';
import { ViewModeToggle, useViewMode } from '@/components/view-toggle';
import { SortControl, sortRepositories, useSortPreferences } from '@/components/sort-control';
import { GroupTabs } from '@/components/group-tabs';
import { CreateGroupDialog } from '@/components/create-group-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AnimatedBackground } from '@/components/animated-background';
import { Plus, RefreshCw, Star, X } from 'lucide-react';
import { findGroupInTree } from '@/lib/group-tree';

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

const PAGE_SIZE = 50;
const licenseLabels: Record<RepositoryLicenseStatus, string> = {
  standard_open_source: '标准开源',
  source_available: '源码可见',
  no_license: '无许可证',
  unknown: '未知',
};
const filterSelectClass = 'h-9 w-full rounded-md border border-input bg-background px-2 text-sm';

interface RepositoryFilters {
  search?: string;
  language?: string;
  licenseStatus?: RepositoryLicenseStatus;
  minPriority?: number;
  maxOpenPrs?: number;
  minExternalPrRatio?: number;
  hasAiPolicyFile?: string;
}

export default function HomePage() {
  const router = useRouter();
  const trpcUtils = trpc.useUtils();
  const [activePanel, setActivePanel] = useState<'collect' | 'following' | null>(null);
  const [viewMode, setViewMode] = useViewMode('list');
  const { sortBy, order, setSortBy, toggleOrder } = useSortPreferences('stars', 'desc');
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null);
  const [isUngroupedSelected, setIsUngroupedSelected] = useState(false);
  const [showCreateGroupDialog, setShowCreateGroupDialog] = useState(false);
  const [filters, setFilters] = useState<RepositoryFilters>({});
  const [includeSubgroups, setIncludeSubgroups] = useState(true);
  const [offset, setOffset] = useState(0);
  const serverSortBy = sortBy === 'updatedAt' ? 'lastFetchedAt'
    : sortBy === 'followedAt' ? 'starredAt' : sortBy;

  const {
    data: repositories,
    isLoading,
    error,
    refetch,
  } = trpc.getRepositories.useQuery({
    ...filters,
    limit: PAGE_SIZE,
    offset,
    groupId: selectedGroupId ?? undefined,
    includeSubgroups: selectedGroupId === null || includeSubgroups,
    sortBy: serverSortBy,
    sortOrder: order,
  }, {
    enabled: !isUngroupedSelected,
    refetchOnWindowFocus: false,
  });

  const {
    data: repositoryCount,
    error: repositoryCountError,
    refetch: refetchRepositoryCount,
  } = trpc.getRepositoryCount.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const {
    data: groups = [],
    error: groupsError,
    refetch: refetchGroups,
  } = trpc.groups.getTree.useQuery(undefined, {
    enabled: true,
    refetchOnWindowFocus: false,
  });

  const { data: ungroupedRepos, isLoading: isUngroupedLoading, error: ungroupedError, refetch: refetchUngrouped } =
    trpc.groupsQuery.getUngroupedRepos.useQuery(undefined, {
      refetchOnWindowFocus: false,
    });

  const createGroupMutation = trpc.groups.create.useMutation({
    onSuccess: async () => {
      await refetchGroups();
      setShowCreateGroupDialog(false);
    },
  });

  const sortedRepositories = useMemo(() => {
    const repos = isUngroupedSelected ? ungroupedRepos : repositories;
    const displayed = dedupeRepositories((repos ?? []).map(normalizeRepository));
    return isUngroupedSelected ? sortRepositories(displayed, sortBy, order) : displayed;
  }, [isUngroupedSelected, ungroupedRepos, repositories, sortBy, order]);

  const currentGroupName = selectedGroupId !== null
    ? findGroupInTree(groups, selectedGroupId)?.name ?? '分组仓库'
    : isUngroupedSelected ? '未分组仓库' : '全部仓库';

  const pageError = groupsError ?? (isUngroupedSelected ? ungroupedError : error);
  const loadError = pageError ?? repositoryCountError;
  const isListLoading = isUngroupedSelected ? isUngroupedLoading : isLoading;
  const isEmptyPage = !isUngroupedSelected && offset > 0 && !isListLoading && !pageError && sortedRepositories.length === 0;

  const handleFilter = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim() || undefined;
    const number = (name: string) => {
      const value = text(name);
      return value === undefined ? undefined : Number(value);
    };
    setFilters({
      search: text('search'),
      language: text('language'),
      licenseStatus: text('licenseStatus') as RepositoryLicenseStatus | undefined,
      minPriority: number('minPriority'),
      maxOpenPrs: number('maxOpenPrs'),
      minExternalPrRatio: number('minExternalPrRatio'),
      hasAiPolicyFile: text('hasAiPolicyFile'),
    });
    setOffset(0);
  };

  const resetFilters = () => {
    setFilters({});
    setIncludeSubgroups(true);
    setOffset(0);
  };

  const handleViewDetails = (id: number) => {
    router.push(`/repository/${id}`);
  };

  const handleCollected = () => {
    void Promise.all([
      trpcUtils.getRepositories.invalidate(),
      trpcUtils.getRepositoryCount.invalidate(),
      refetchGroups(),
      refetchUngrouped(),
    ]);
  };

  const handleSelectFromFollowing = (fullName: string) => {
    setActivePanel('collect');
    (window as { __pendingCollectRepo?: string }).__pendingCollectRepo = fullName;
  };

  const handleRetry = () => {
    void Promise.all([
      refetchGroups(),
      refetchRepositoryCount(),
      isUngroupedSelected ? refetchUngrouped() : refetch(),
    ]);
  };

  const handleSelectScope = (groupId: number | null, ungrouped = false) => {
    setSelectedGroupId(groupId);
    setIsUngroupedSelected(ungrouped);
    setOffset(0);
  };

  const handleCreateGroup = (input: CreateGroupInput) => {
    createGroupMutation.mutate(input);
  };

  return (
    <main className="min-h-screen">
      <AnimatedBackground />

      <div className="container mx-auto max-w-7xl px-4 py-6 sm:py-8">
        <header className="command-page-header mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <p className="command-kicker">仓库控制台</p>
            <h1 className="text-2xl font-semibold tracking-tight">仓库工作区</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              浏览已采集仓库，按分组筛选并进入详情或分析。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              aria-controls="home-action-panel"
              aria-expanded={activePanel === 'collect'}
              onClick={() =>
                setActivePanel((current) => (current === 'collect' ? null : 'collect'))
              }
            >
              <Plus />
              采集仓库
            </Button>
            <Button
              variant="outline"
              aria-controls="home-action-panel"
              aria-expanded={activePanel === 'following'}
              onClick={() =>
                setActivePanel((current) => (current === 'following' ? null : 'following'))
              }
            >
              <Star />
              我的关注
            </Button>
          </div>
        </header>

        {activePanel && (
          <section
            id="home-action-panel"
            aria-label={activePanel === 'collect' ? '采集仓库' : '我的关注'}
            className="command-surface relative mb-8 p-4 sm:p-6"
          >
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute right-2 top-2"
              onClick={() => setActivePanel(null)}
              aria-label="关闭面板"
            >
              <X />
            </Button>
            {activePanel === 'collect' ? (
              <CollectForm onCollected={handleCollected} />
            ) : (
              <FollowingList onSelectRepo={handleSelectFromFollowing} />
            )}
          </section>
        )}

        <section aria-labelledby="repository-list-heading" className="min-w-0">
          <GroupTabs
            groups={groups}
            selectedGroupId={selectedGroupId}
            isUngroupedSelected={isUngroupedSelected}
            totalRepoCount={repositoryCount?.count ?? 0}
            ungroupedRepoCount={ungroupedRepos?.length ?? 0}
            onSelectAll={() => handleSelectScope(null)}
            onSelectUngrouped={() => handleSelectScope(null, true)}
            onSelectGroup={(group) => handleSelectScope(group.id)}
            onCreateGroup={() => setShowCreateGroupDialog(true)}
          />

          <div className="command-toolbar my-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 id="repository-list-heading" className="text-lg font-semibold">
                {currentGroupName}
              </h2>
              <p className="text-sm text-muted-foreground">
                当前显示 {sortedRepositories.length} 个仓库
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SortControl
                value={sortBy}
                order={order}
                onSortChange={(value) => {
                  setSortBy(value);
                  setOffset(0);
                }}
                onOrderToggle={() => {
                  toggleOrder();
                  setOffset(0);
                }}
              />
              <ViewModeToggle value={viewMode} onChange={setViewMode} />
            </div>
          </div>

          <details className="command-surface mb-4 p-3" hidden={isUngroupedSelected}>
            <summary className="cursor-pointer text-sm font-medium">
              仓库筛选 {Object.values(filters).some((value) => value !== undefined) && '· 已启用'}
            </summary>
            <form onSubmit={handleFilter} onReset={resetFilters} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-1 text-xs">
                <span>关键词</span>
                <Input name="search" maxLength={200} placeholder="仓库名、描述或备注" />
              </label>
              <label className="space-y-1 text-xs">
                <span>语言</span>
                <Input name="language" maxLength={100} placeholder="例如 TypeScript" />
              </label>
              <label className="space-y-1 text-xs">
                <span>许可证状态</span>
                <select name="licenseStatus" className={filterSelectClass}>
                  <option value="">不限</option>
                  {Object.entries(licenseLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs">
                <span>最低优先级</span>
                <Input name="minPriority" type="number" min={0} max={100} placeholder="不限" />
              </label>
              <label className="space-y-1 text-xs">
                <span>最大 Open PR</span>
                <Input name="maxOpenPrs" type="number" min={0} max={Number.MAX_SAFE_INTEGER} placeholder="不限" />
              </label>
              <label className="space-y-1 text-xs">
                <span>最低外部 PR 占比</span>
                <select name="minExternalPrRatio" className={filterSelectClass}>
                  <option value="">不限</option>
                  <option value="0.25">≥25%</option>
                  <option value="0.5">≥50%</option>
                  <option value="0.75">≥75%</option>
                </select>
              </label>
              <label className="space-y-1 text-xs">
                <span>AI 规则文件</span>
                <select name="hasAiPolicyFile" className={filterSelectClass}>
                  <option value="">不限</option>
                  {['AGENTS.md', 'AI_POLICY.md', 'CLAUDE.md', 'CONTRIBUTING.md'].map((file) => (
                    <option key={file} value={file}>{file}</option>
                  ))}
                </select>
              </label>
              {selectedGroupId !== null && (
                <label className="space-y-1 text-xs">
                  <span>分组范围</span>
                  <select
                    className={filterSelectClass}
                    value={includeSubgroups ? 'aggregate' : 'direct'}
                    onChange={(event) => {
                      setIncludeSubgroups(event.target.value === 'aggregate');
                      setOffset(0);
                    }}
                  >
                    <option value="aggregate">含子分组</option>
                    <option value="direct">仅直接成员</option>
                  </select>
                </label>
              )}
              <div className="flex gap-2 sm:col-span-2 lg:col-span-4">
                <Button type="submit" size="sm">应用筛选</Button>
                <Button type="reset" size="sm" variant="outline">重置筛选</Button>
              </div>
            </form>
          </details>
          {isUngroupedSelected && (
            <p className="mb-4 text-xs text-muted-foreground">仓库筛选适用于全部仓库和指定分组。</p>
          )}

          {isListLoading && (
            <div aria-busy="true" aria-label="正在加载仓库" className="space-y-2">
              {[0, 1, 2].map((item) => (
                <div key={item} className="h-28 animate-pulse-soft rounded-lg border bg-muted/50" />
              ))}
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="command-surface border-destructive/30 bg-destructive/5 px-4 py-6 text-center"
            >
              <p className="font-medium text-destructive">仓库数据加载失败</p>
              <p className="mt-1 text-sm text-muted-foreground">请检查 API 与数据库连接后重试。</p>
              <details className="mx-auto mt-3 max-w-3xl text-left text-xs text-muted-foreground">
                <summary className="cursor-pointer text-center">查看错误详情</summary>
                <p className="mt-2 break-words rounded bg-background/70 p-3">{loadError.message}</p>
              </details>
              <Button variant="outline" className="mt-4" onClick={handleRetry}>
                <RefreshCw />
                重新加载
              </Button>
            </div>
          )}

          {!isListLoading && !pageError && sortedRepositories.length === 0 && (
            <div className="command-surface border-dashed px-4 py-10 text-center">
              {isEmptyPage ? (
                <>
                  <p className="font-medium">当前页没有更多仓库</p>
                  <Button variant="outline" className="mt-4" onClick={() => setOffset(offset - PAGE_SIZE)}>
                    返回上一页
                  </Button>
                </>
              ) : (
                <>
                  <p className="font-medium">当前范围内还没有仓库</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    采集一个 GitHub 仓库，或切换到其他分组查看。
                  </p>
                  <Button className="mt-4" onClick={() => setActivePanel('collect')}>
                    <Plus />
                    采集仓库
                  </Button>
                </>
              )}
            </div>
          )}

          {!isListLoading && !pageError && sortedRepositories.length > 0 && (
            <>
              <div
                className={
                  viewMode === 'card' ? 'grid grid-cols-1 gap-4 md:grid-cols-2' : 'grid gap-3'
                }
              >
                {sortedRepositories.map((repo) => (
                  <RepositoryCard
                    key={repo.id}
                    repository={repo}
                    onViewDetails={handleViewDetails}
                    viewMode={viewMode}
                  />
                ))}
              </div>
            </>
          )}
          {!isUngroupedSelected && !isEmptyPage && (offset > 0 || repositories?.length === PAGE_SIZE) && (
            <nav aria-label="仓库分页" className="mt-6 flex items-center justify-center gap-3">
              <Button variant="outline" onClick={() => setOffset(offset - PAGE_SIZE)} disabled={offset === 0}>
                上一页
              </Button>
              <span className="text-sm text-muted-foreground">第 {offset / PAGE_SIZE + 1} 页</span>
              <Button variant="outline" onClick={() => setOffset(offset + PAGE_SIZE)} disabled={repositories?.length !== PAGE_SIZE}>
                下一页
              </Button>
            </nav>
          )}
        </section>
      </div>

      <CreateGroupDialog
        open={showCreateGroupDialog}
        onOpenChange={setShowCreateGroupDialog}
        onCreate={handleCreateGroup}
        groups={groups}
        defaultParentId={selectedGroupId}
      />
    </main>
  );
}
