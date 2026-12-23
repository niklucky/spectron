ALTER TABLE "issue_sprints" ADD COLUMN "result" text;--> statement-breakpoint
ALTER TABLE "issue_sprints" ADD COLUMN "result_estimate" integer;--> statement-breakpoint
ALTER TABLE "issue_sprints" ADD COLUMN "result_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issue_sprints" ADD CONSTRAINT "issue_sprints_result" CHECK ("issue_sprints"."result" IN ('done', 'open', 'cancelled'));