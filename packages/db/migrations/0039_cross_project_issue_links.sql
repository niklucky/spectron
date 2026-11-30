ALTER TABLE "issue_links" DROP CONSTRAINT "issue_links_target_fk";
--> statement-breakpoint
DROP INDEX "issue_links_local_pair_unique";--> statement-breakpoint
ALTER TABLE "issue_links" ADD COLUMN "target_project_id" text;--> statement-breakpoint
-- Every existing link joins two issues of the same project.
UPDATE "issue_links" SET "target_project_id" = "project_id" WHERE "target_issue_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_target_fk" FOREIGN KEY ("target_project_id","target_issue_id") REFERENCES "public"."issues"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_links_target_project_idx" ON "issue_links" USING btree ("target_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_links_local_pair_unique" ON "issue_links" USING btree (least("issue_id", "target_issue_id"),greatest("issue_id", "target_issue_id")) WHERE "issue_links"."label" IS NULL AND "issue_links"."target_issue_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_target_project" CHECK (("issue_links"."target_issue_id" IS NULL) = ("issue_links"."target_project_id" IS NULL));--> statement-breakpoint
-- Each end is notified in its own project. Updates also refresh the ends the row left.
-- An end linked to another project's issue is only delivered to members of both
-- (`visibleTo`): the link is hidden from members of one side.
CREATE OR REPLACE FUNCTION notify_issue_link_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  projects text[] := ARRAY[]::text[];
  issues text[] := ARRAY[]::text[];
  others text[] := ARRAY[]::text[];
  i int;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    projects := projects || ARRAY[NEW.project_id, NEW.target_project_id];
    issues := issues || ARRAY[NEW.issue_id, NEW.target_issue_id];
    others := others || ARRAY[NEW.target_project_id, NEW.project_id];
  END IF;
  IF TG_OP <> 'INSERT' THEN
    projects := projects || ARRAY[OLD.project_id, OLD.target_project_id];
    issues := issues || ARRAY[OLD.issue_id, OLD.target_issue_id];
    others := others || ARRAY[OLD.target_project_id, OLD.project_id];
  END IF;
  FOR i IN 1 .. array_length(issues, 1) LOOP
    CONTINUE WHEN issues[i] IS NULL;
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM generate_series(1, i - 1) j
      WHERE issues[j] = issues[i] AND others[j] IS NOT DISTINCT FROM others[i]
    );
    PERFORM pg_notify('spectron_flow', json_build_object(
      'projectId', projects[i], 'issueId', issues[i], 'kind', 'issue',
      'visibleTo', CASE WHEN others[i] <> projects[i] THEN others[i] END
    )::text);
  END LOOP;
  RETURN NULL;
END;
$$;
