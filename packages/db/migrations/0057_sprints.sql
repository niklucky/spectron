CREATE TABLE "sprints" (
	"external_id" text,
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"goal" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'planned' NOT NULL,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "sprints_state" CHECK ("sprints"."state" IN ('planned', 'active', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "issue_sprints" (
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"sprint_id" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "issue_sprints_issue_id_sprint_id_pk" PRIMARY KEY("issue_id","sprint_id")
);
--> statement-breakpoint
CREATE INDEX "issue_sprints_sprint_idx" ON "issue_sprints" USING btree ("sprint_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "sprints_project_id_unique" ON "sprints" USING btree ("project_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "sprints_project_external_unique" ON "sprints" USING btree ("project_id","external_id") WHERE "sprints"."external_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "sprints_project_state_idx" ON "sprints" USING btree ("project_id","state");
--> statement-breakpoint
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "issue_sprints" ADD CONSTRAINT "issue_sprints_issue_fk" FOREIGN KEY ("project_id","issue_id") REFERENCES "public"."issues"("project_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "issue_sprints" ADD CONSTRAINT "issue_sprints_sprint_fk" FOREIGN KEY ("project_id","sprint_id") REFERENCES "public"."sprints"("project_id","id") ON DELETE cascade ON UPDATE no action;
