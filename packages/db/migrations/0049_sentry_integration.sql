CREATE TABLE "sentry_deliveries" (
	"integration_id" text NOT NULL,
	"request_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sentry_deliveries_integration_id_request_id_pk" PRIMARY KEY("integration_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "sentry_integrations" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"base_url" text NOT NULL,
	"organization" text NOT NULL,
	"encrypted_token" text,
	"encrypted_secret" text,
	"sentry_projects" text[] DEFAULT '{}'::text[] NOT NULL,
	"sentry_project_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sentry_integrations_connected" CHECK (("sentry_integrations"."encrypted_token" IS NULL) = ("sentry_integrations"."encrypted_secret" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "sentry_issues" (
	"integration_id" text NOT NULL,
	"sentry_issue_id" text NOT NULL,
	"short_id" text,
	"sentry_project_id" text,
	"issue_id" text NOT NULL,
	"remote_status" text NOT NULL,
	"pending_status" text,
	"generation" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"locked_until" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sentry_issues_integration_id_sentry_issue_id_pk" PRIMARY KEY("integration_id","sentry_issue_id"),
	CONSTRAINT "sentry_issues_issue_id_unique" UNIQUE("issue_id")
);
--> statement-breakpoint
ALTER TABLE "external_identities" DROP CONSTRAINT "external_identities_one_source";--> statement-breakpoint
ALTER TABLE "external_identities" ADD COLUMN "sentry_integration_id" text;--> statement-breakpoint
ALTER TABLE "sentry_deliveries" ADD CONSTRAINT "sentry_deliveries_integration_id_sentry_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."sentry_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD CONSTRAINT "sentry_integrations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sentry_integrations" ADD CONSTRAINT "sentry_integrations_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sentry_issues" ADD CONSTRAINT "sentry_issues_integration_id_sentry_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."sentry_integrations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sentry_issues" ADD CONSTRAINT "sentry_issues_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sentry_integrations_project" ON "sentry_integrations" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "sentry_issues_pending" ON "sentry_issues" USING btree ("next_attempt_at") WHERE "sentry_issues"."pending_status" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_sentry_integration_id_sentry_integrations_id_fk" FOREIGN KEY ("sentry_integration_id") REFERENCES "public"."sentry_integrations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "external_identities_sentry_unique" ON "external_identities" USING btree ("sentry_integration_id","external_id");--> statement-breakpoint
ALTER TABLE "external_identities" ADD CONSTRAINT "external_identities_one_source" CHECK (num_nonnulls("external_identities"."integration_id", "external_identities"."tracker_integration_id", "external_identities"."sentry_integration_id") = 1);