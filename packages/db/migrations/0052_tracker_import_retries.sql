CREATE TABLE "tracker_import_retries" (
	"integration_id" text NOT NULL,
	"external_id" text NOT NULL,
	"external_key" text NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tracker_import_retries_integration_id_external_id_pk" PRIMARY KEY("integration_id","external_id")
);
--> statement-breakpoint
ALTER TABLE "tracker_import_retries" ADD CONSTRAINT "tracker_import_retries_integration_id_project_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."project_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tracker_import_retries_due_idx" ON "tracker_import_retries" USING btree ("integration_id","available_at");