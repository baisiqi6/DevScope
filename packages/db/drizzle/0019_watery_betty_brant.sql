ALTER TYPE "public"."job_status" ADD VALUE IF NOT EXISTS 'blocked_auth';--> statement-breakpoint
CREATE TYPE "public"."job_principal_kind" AS ENUM('user', 'system');--> statement-breakpoint
CREATE TYPE "public"."job_source" AS ENUM('manual', 'scheduled', 'maintenance');--> statement-breakpoint
CREATE TABLE "github_credentials" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"provider_subject" text NOT NULL,
	"encrypted_access_token" text NOT NULL,
	"granted_scopes" text DEFAULT '' NOT NULL,
	"expires_at" timestamp,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "github_credentials_token_nonempty" CHECK (length(btrim("github_credentials"."encrypted_access_token")) > 0)
);
--> statement-breakpoint
CREATE TABLE "github_discovery_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"snapshot_id" integer NOT NULL,
	"rank" integer NOT NULL,
	"github_repo_id" text,
	"full_name" text NOT NULL,
	"name" text NOT NULL,
	"owner" text NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"language" text,
	"stars" integer DEFAULT 0 NOT NULL,
	"forks" integer DEFAULT 0 NOT NULL,
	"open_issues" integer DEFAULT 0 NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_discovery_snapshots" (
	"id" serial PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"snapshot_date" text NOT NULL,
	"query_fingerprint" text NOT NULL,
	"query" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"entry_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" RENAME COLUMN "user_id" TO "owner_user_id";--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "owner_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" RENAME CONSTRAINT "jobs_user_id_users_id_fk" TO "jobs_owner_user_id_users_id_fk";--> statement-breakpoint
DROP INDEX "jobs_user_idempotency_key_unique";--> statement-breakpoint
DROP INDEX "jobs_user_type_idx";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "principal_kind" "job_principal_kind";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "principal_key" text;--> statement-breakpoint
UPDATE "jobs"
SET "principal_kind" = 'user', "principal_key" = 'user:' || "owner_user_id"::text
WHERE "principal_kind" IS NULL;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "principal_kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "principal_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "source" "job_source" DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "github_credentials" ADD CONSTRAINT "github_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_discovery_entries" ADD CONSTRAINT "github_discovery_entries_snapshot_id_github_discovery_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."github_discovery_snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_credentials_user_id_unique" ON "github_credentials" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "github_credentials_revoked_at_idx" ON "github_credentials" USING btree ("revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "github_discovery_entries_snapshot_rank_unique" ON "github_discovery_entries" USING btree ("snapshot_id","rank");--> statement-breakpoint
CREATE UNIQUE INDEX "github_discovery_entries_snapshot_repo_unique" ON "github_discovery_entries" USING btree ("snapshot_id","full_name");--> statement-breakpoint
CREATE INDEX "github_discovery_entries_full_name_idx" ON "github_discovery_entries" USING btree ("full_name");--> statement-breakpoint
CREATE UNIQUE INDEX "github_discovery_snapshots_source_date_fingerprint_unique" ON "github_discovery_snapshots" USING btree ("source","snapshot_date","query_fingerprint");--> statement-breakpoint
CREATE INDEX "github_discovery_snapshots_latest_idx" ON "github_discovery_snapshots" USING btree ("source","fetched_at");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_principal_type_idempotency_key_unique" ON "jobs" USING btree ("principal_key","type","idempotency_key");--> statement-breakpoint
CREATE INDEX "jobs_owner_user_type_idx" ON "jobs" USING btree ("owner_user_id","type");--> statement-breakpoint
CREATE INDEX "jobs_principal_type_idx" ON "jobs" USING btree ("principal_key","type");--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_principal_owner_consistency" CHECK ((
      ("jobs"."principal_kind" = 'user' AND "jobs"."owner_user_id" IS NOT NULL
        AND "jobs"."principal_key" = ('user:' || "jobs"."owner_user_id"::text))
      OR
      ("jobs"."principal_kind" = 'system' AND "jobs"."owner_user_id" IS NULL
        AND "jobs"."principal_key" LIKE 'system:%' AND length("jobs"."principal_key") > 7)
    ));
