BEGIN;

DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1797996362195
    ) THEN
      RAISE EXCEPTION 'refusing rollback of 0020 while newer migrations are applied';
    END IF;
  END IF;
END;
$$;

ALTER TABLE "repositories"
  DROP CONSTRAINT IF EXISTS "repositories_open_issue_count_nonneg",
  DROP CONSTRAINT IF EXISTS "repositories_open_pr_count_nonneg",
  DROP CONSTRAINT IF EXISTS "repositories_recent_merged_pr_count_nonneg",
  DROP CONSTRAINT IF EXISTS "repositories_recent_external_merged_pr_count_valid",
  DROP CONSTRAINT IF EXISTS "repositories_ai_policy_files_shape",
  DROP CONSTRAINT IF EXISTS "repositories_ai_policy_excerpts_shape",
  DROP COLUMN IF EXISTS "open_issue_count",
  DROP COLUMN IF EXISTS "open_pr_count",
  DROP COLUMN IF EXISTS "recent_merged_pr_count",
  DROP COLUMN IF EXISTS "recent_external_merged_pr_count",
  DROP COLUMN IF EXISTS "latest_merged_pr_at",
  DROP COLUMN IF EXISTS "ai_policy_files",
  DROP COLUMN IF EXISTS "ai_policy_excerpts",
  DROP COLUMN IF EXISTS "contribution_signals_fetched_at";

DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797996362195;
  END IF;
END;
$$;

COMMIT;
