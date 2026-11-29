DROP INDEX "issue_links_local_pair_unique";--> statement-breakpoint
ALTER TABLE "issue_links" ADD COLUMN "source" text DEFAULT 'spectron' NOT NULL;--> statement-breakpoint
-- Until now only the Jira import recorded links, so every recorded link came from Jira.
UPDATE "issue_links" SET "source" = 'jira' WHERE "id" IN (SELECT "local_id" FROM "integration_records" WHERE "kind" = 'link');--> statement-breakpoint
CREATE UNIQUE INDEX "issue_links_local_pair_unique" ON "issue_links" USING btree ("project_id",least("issue_id", "target_issue_id"),greatest("issue_id", "target_issue_id")) WHERE "issue_links"."source" = 'spectron' AND "issue_links"."target_issue_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_source" CHECK ("issue_links"."source" IN ('spectron', 'jira'));
