import { index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export const githubDiscoverySnapshots = pgTable("github_discovery_snapshots", {
  id: serial("id").primaryKey(),
  source: text("source").notNull(),
  snapshotDate: text("snapshot_date").notNull(),
  queryFingerprint: text("query_fingerprint").notNull(),
  query: text("query").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  entryCount: integer("entry_count").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  sourceDateFingerprintUnique: uniqueIndex("github_discovery_snapshots_source_date_fingerprint_unique").on(
    table.source,
    table.snapshotDate,
    table.queryFingerprint,
  ),
  latestIdx: index("github_discovery_snapshots_latest_idx").on(table.source, table.fetchedAt),
}));

export const githubDiscoveryEntries = pgTable("github_discovery_entries", {
  id: serial("id").primaryKey(),
  snapshotId: integer("snapshot_id")
    .references(() => githubDiscoverySnapshots.id, { onDelete: "cascade" })
    .notNull(),
  rank: integer("rank").notNull(),
  githubRepoId: text("github_repo_id"),
  fullName: text("full_name").notNull(),
  name: text("name").notNull(),
  owner: text("owner").notNull(),
  url: text("url").notNull(),
  description: text("description"),
  language: text("language"),
  stars: integer("stars").default(0).notNull(),
  forks: integer("forks").default(0).notNull(),
  openIssues: integer("open_issues").default(0).notNull(),
  topics: jsonb("topics").$type<string[]>().default([]).notNull(),
  evidence: jsonb("evidence").$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  snapshotRankUnique: uniqueIndex("github_discovery_entries_snapshot_rank_unique").on(table.snapshotId, table.rank),
  snapshotRepoUnique: uniqueIndex("github_discovery_entries_snapshot_repo_unique").on(table.snapshotId, table.fullName),
  fullNameIdx: index("github_discovery_entries_full_name_idx").on(table.fullName),
}));

export type GitHubDiscoverySnapshot = typeof githubDiscoverySnapshots.$inferSelect;
export type NewGitHubDiscoverySnapshot = typeof githubDiscoverySnapshots.$inferInsert;
export type GitHubDiscoveryEntry = typeof githubDiscoveryEntries.$inferSelect;
export type NewGitHubDiscoveryEntry = typeof githubDiscoveryEntries.$inferInsert;
