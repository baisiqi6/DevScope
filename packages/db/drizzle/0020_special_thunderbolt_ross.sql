ALTER TABLE "repositories" ADD COLUMN "open_issue_count" integer;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "open_pr_count" integer;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "recent_merged_pr_count" integer;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "recent_external_merged_pr_count" integer;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "latest_merged_pr_at" timestamp;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "ai_policy_files" jsonb;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "ai_policy_excerpts" jsonb;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "contribution_signals_fetched_at" timestamp;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_open_issue_count_nonneg" CHECK ("repositories"."open_issue_count" IS NULL OR "repositories"."open_issue_count" >= 0);--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_open_pr_count_nonneg" CHECK ("repositories"."open_pr_count" IS NULL OR "repositories"."open_pr_count" >= 0);--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_recent_merged_pr_count_nonneg" CHECK ("repositories"."recent_merged_pr_count" IS NULL OR "repositories"."recent_merged_pr_count" >= 0);--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_recent_external_merged_pr_count_valid" CHECK ("repositories"."recent_external_merged_pr_count" IS NULL OR ("repositories"."recent_external_merged_pr_count" >= 0 AND ("repositories"."recent_merged_pr_count" IS NULL OR "repositories"."recent_external_merged_pr_count" <= "repositories"."recent_merged_pr_count")));--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_ai_policy_files_shape" CHECK ("repositories"."ai_policy_files" IS NULL OR (jsonb_typeof("repositories"."ai_policy_files") = 'array' AND jsonb_array_length("repositories"."ai_policy_files") <= 16));--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_ai_policy_excerpts_shape" CHECK ("repositories"."ai_policy_excerpts" IS NULL OR (jsonb_typeof("repositories"."ai_policy_excerpts") = 'array' AND jsonb_array_length("repositories"."ai_policy_excerpts") <= 8 AND octet_length("repositories"."ai_policy_excerpts"::text) <= 4096));