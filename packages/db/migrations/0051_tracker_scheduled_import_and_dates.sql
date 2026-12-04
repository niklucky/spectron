CREATE TABLE "issue_history_source_dates" (
	"history_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "schedule_minutes" integer;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "schedule_user_id" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "next_import_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "scheduled_import_watermark" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "last_scheduled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "last_schedule_result" text;--> statement-breakpoint
ALTER TABLE "issue_history_source_dates" ADD CONSTRAINT "issue_history_source_dates_history_id_issue_history_id_fk" FOREIGN KEY ("history_id") REFERENCES "public"."issue_history"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_schedule_user_id_users_id_fk" FOREIGN KEY ("schedule_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;