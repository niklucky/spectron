CREATE TABLE "tracker_incremental_issues" (
	"integration_id" text NOT NULL,
	"external_id" text NOT NULL,
	"external_key" text NOT NULL,
	CONSTRAINT "tracker_incremental_issues_integration_id_external_id_pk" PRIMARY KEY("integration_id","external_id")
);
--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "scheduled_incremental_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracker_incremental_issues" ADD CONSTRAINT "tracker_incremental_issues_integration_id_project_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."project_integrations"("id") ON DELETE cascade ON UPDATE no action;