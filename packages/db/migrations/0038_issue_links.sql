CREATE TABLE "issue_links" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"target_issue_id" text,
	"external_target" jsonb,
	"label" text,
	"target_label" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_links_one_target" CHECK (num_nonnulls("issue_links"."target_issue_id", "issue_links"."external_target") = 1),
	CONSTRAINT "issue_links_not_self" CHECK ("issue_links"."target_issue_id" IS NULL OR "issue_links"."target_issue_id" <> "issue_links"."issue_id")
);
--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_issue_fk" FOREIGN KEY ("project_id","issue_id") REFERENCES "public"."issues"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_target_fk" FOREIGN KEY ("project_id","target_issue_id") REFERENCES "public"."issues"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_links_issue_idx" ON "issue_links" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_links_target_idx" ON "issue_links" USING btree ("target_issue_id");--> statement-breakpoint
CREATE INDEX "issue_links_project_idx" ON "issue_links" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_links_local_pair_unique" ON "issue_links" USING btree ("project_id",least("issue_id", "target_issue_id"),greatest("issue_id", "target_issue_id")) WHERE "issue_links"."label" IS NULL AND "issue_links"."target_issue_id" IS NOT NULL;--> statement-breakpoint
-- A link shows on both issues, so open tabs refresh both ends.
CREATE FUNCTION notify_issue_link_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record := COALESCE(NEW, OLD);
  sides text[] := ARRAY[r.issue_id, r.target_issue_id];
  side text;
BEGIN
  IF TG_OP = 'UPDATE' THEN sides := sides || OLD.target_issue_id; END IF;
  FOREACH side IN ARRAY sides LOOP
    IF side IS NOT NULL THEN
      PERFORM pg_notify('spectron_flow', json_build_object(
        'projectId', r.project_id, 'issueId', side, 'kind', 'issue'
      )::text);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER flow_change AFTER INSERT OR UPDATE OR DELETE ON issue_links
FOR EACH ROW EXECUTE FUNCTION notify_issue_link_change();
