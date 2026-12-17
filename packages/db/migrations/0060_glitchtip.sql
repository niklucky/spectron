CREATE TABLE "sentry_imports" (
	"integration_id" text NOT NULL,
	"sentry_issue_id" text NOT NULL,
	"title" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sentry_imports_integration_id_sentry_issue_id_pk" PRIMARY KEY("integration_id","sentry_issue_id")
);
--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD COLUMN "kind" text DEFAULT 'sentry' NOT NULL;--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD COLUMN "next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD COLUMN "check_error" text;--> statement-breakpoint
ALTER TABLE "sentry_imports" ADD CONSTRAINT "sentry_imports_integration_id_sentry_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."sentry_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sentry_imports_due" ON "sentry_imports" USING btree ("next_attempt_at");--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD CONSTRAINT "sentry_integrations_kind" CHECK ("sentry_integrations"."kind" IN ('sentry', 'glitchtip'));