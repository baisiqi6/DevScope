/**
 * @package @devscope/web
 * @description SortControl 组件
 *
 * 提供仓库排序功能，支持多种排序方式和正序/倒序切换。
 */

'use client';

import { useEffect, useState } from 'react';
import { Button } from './ui/button';
import { ArrowUp, ArrowDown } from 'lucide-react';

export type SortBy = 'name' | 'stars' | 'forks' | 'priority' | 'updatedAt' | 'followedAt'
  | 'openPrCount' | 'externalPrRatio' | 'latestMergedPrAt';
export type SortOrder = 'asc' | 'desc';

interface SortOption {
  value: SortBy;
  label: string;
}

const sortOptions: SortOption[] = [
  { value: 'name', label: '名称' },
  { value: 'stars', label: 'Star' },
  { value: 'forks', label: 'Fork' },
  { value: 'priority', label: '优先级' },
  { value: 'updatedAt', label: '最近采集' },
  { value: 'followedAt', label: '最近关注' },
  { value: 'openPrCount', label: '开放 PR' },
  { value: 'externalPrRatio', label: '外部 PR 占比' },
  { value: 'latestMergedPrAt', label: '最近合并 PR' },
];

interface SortControlProps {
  value: SortBy;
  order: SortOrder;
  onSortChange: (sortBy: SortBy) => void;
  onOrderToggle: () => void;
}

export function SortControl({ value, order, onSortChange, onOrderToggle }: SortControlProps) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label="仓库排序">
      <div>
        <label htmlFor="repository-sort" className="sr-only">
          排序方式
        </label>
        <select
          id="repository-sort"
          value={value}
          onChange={(e) => onSortChange(e.target.value as SortBy)}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm font-medium ring-offset-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          {sortOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <Button
        size="sm"
        variant="outline"
        onClick={onOrderToggle}
        className="h-9 px-2.5"
        aria-label={order === 'asc' ? '当前正序，切换为倒序' : '当前倒序，切换为正序'}
      >
        {order === 'asc' ? <ArrowUp /> : <ArrowDown />}
        <span className="hidden sm:inline">{order === 'asc' ? '正序' : '倒序'}</span>
      </Button>
    </div>
  );
}

/**
 * Hook for persisting sort preferences in localStorage
 */
export function useSortPreferences(
  initialSortBy: SortBy = 'stars',
  initialOrder: SortOrder = 'desc'
) {
  const [sortBy, setSortBy] = useState<SortBy>(initialSortBy);
  const [order, setOrder] = useState<SortOrder>(initialOrder);

  useEffect(() => {
    const savedSortBy = localStorage.getItem('repository-sort-by') as SortBy | null;
    const savedOrder = localStorage.getItem('repository-sort-order') as SortOrder | null;
    if (savedSortBy && sortOptions.some(({ value }) => value === savedSortBy)) setSortBy(savedSortBy);
    if (savedOrder === 'asc' || savedOrder === 'desc') setOrder(savedOrder);
  }, []);

  const handleSetSortBy = (value: SortBy) => {
    setSortBy(value);
    localStorage.setItem('repository-sort-by', value);
  };

  const handleToggleOrder = () => {
    const newOrder = order === 'asc' ? 'desc' : 'asc';
    setOrder(newOrder);
    localStorage.setItem('repository-sort-order', newOrder);
  };

  return { sortBy, order, setSortBy: handleSetSortBy, toggleOrder: handleToggleOrder };
}

interface SortableRepository {
  id?: number;
  name?: string;
  owner?: string;
  stars?: number | null;
  forks?: number | null;
  priority?: number | null;
  lastFetchedAt?: string | null;
  starredAt?: string | null;
  openPrCount?: number | null;
  recentMergedPrCount?: number | null;
  recentExternalMergedPrCount?: number | null;
  latestMergedPrAt?: string | null;
}

function sortValue(repo: SortableRepository, sortBy: Exclude<SortBy, 'name'>): number | null | undefined {
  switch (sortBy) {
    case 'priority':
      return repo.priority ?? 0;
    case 'updatedAt':
      return repo.lastFetchedAt ? Date.parse(repo.lastFetchedAt) : null;
    case 'followedAt':
      return repo.starredAt ? Date.parse(repo.starredAt) : null;
    case 'latestMergedPrAt':
      return repo.latestMergedPrAt ? Date.parse(repo.latestMergedPrAt) : null;
    case 'externalPrRatio':
      return repo.recentMergedPrCount && repo.recentMergedPrCount > 0 && repo.recentExternalMergedPrCount != null
        ? repo.recentExternalMergedPrCount / repo.recentMergedPrCount
        : null;
    default:
      return repo[sortBy];
  }
}

export function sortRepositories<T extends SortableRepository>(
  repositories: T[],
  sortBy: SortBy,
  order: SortOrder,
): T[] {
  const direction = order === 'asc' ? 1 : -1;
  return [...repositories].sort((a, b) => {
    const byId = (b.id ?? 0) - (a.id ?? 0);
    if (sortBy === 'name') {
      const aName = (a.owner + '/' + a.name).toLowerCase();
      const bName = (b.owner + '/' + b.name).toLowerCase();
      return direction * aName.localeCompare(bName) || byId;
    }

    const aValue = sortValue(a, sortBy);
    const bValue = sortValue(b, sortBy);
    if (aValue == null) return bValue == null ? byId : 1;
    if (bValue == null) return -1;
    return direction * (aValue - bValue) || byId;
  });
}
