ALTER TABLE "export_worklogs" ADD COLUMN "imported_local_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "worklog_import_cursor" text;