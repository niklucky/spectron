CREATE TABLE "issue_snoozes" (
	"issue_id" text NOT NULL,
	"user_id" text NOT NULL,
	"until" timestamp with time zone,
	"snoozed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_snoozes_user_id_issue_id_pk" PRIMARY KEY("user_id","issue_id")
);
--> statement-breakpoint
ALTER TABLE "issue_snoozes" ADD CONSTRAINT "issue_snoozes_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_snoozes" ADD CONSTRAINT "issue_snoozes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A mention ends the mentioned user's snooze for good: removing the mention
-- later must not hide the issue again. Self-mentions don't count; an imported
-- comment's author is its external identity's local user.
CREATE FUNCTION end_snooze_on_mention() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL THEN RETURN NULL; END IF;
  DELETE FROM issue_snoozes s USING issue_comments c
    LEFT JOIN external_identities e ON e.id = c.external_author_id
    WHERE c.id = NEW.comment_id AND s.issue_id = c.issue_id AND s.user_id = NEW.user_id
      AND COALESCE(c.author_id, e.local_user_id) IS DISTINCT FROM NEW.user_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER end_snooze_on_mention AFTER INSERT OR UPDATE OF deleted_at ON comment_mentions
FOR EACH ROW WHEN (NEW.deleted_at IS NULL) EXECUTE FUNCTION end_snooze_on_mention();
