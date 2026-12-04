ALTER TABLE "project_integrations" ADD COLUMN "scheduled_full_scan_cursor" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "scheduled_full_scan_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracker_import_retries" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;