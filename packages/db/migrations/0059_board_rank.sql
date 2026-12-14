-- The board keeps the order it showed until now: latest activity first, where activity is the
-- last change, the last history entry (at its source date for imports) or the last local handoff.
-- Worked out before the column is added, so "issues" is locked only while the ranks are written.
CREATE TEMP TABLE board_seed AS
SELECT i.id, row_number() OVER (
  PARTITION BY i.project_id
  ORDER BY greatest(i.updated_at, history.at, handoffs.at) DESC, i.number DESC
) AS n
FROM "issues" i
LEFT JOIN (
  SELECT h.issue_id, max(coalesce(d.created_at, h.created_at)) AS at
  FROM "issue_history" h LEFT JOIN "issue_history_source_dates" d ON d.history_id = h.id
  GROUP BY h.issue_id
) history ON history.issue_id = i.id
LEFT JOIN (
  SELECT issue_id, max(created_at) AS at FROM "local_handoffs" GROUP BY issue_id
) handoffs ON handoffs.issue_id = i.id;
--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "board_rank" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "issues_project_board_rank_idx" ON "issues" USING btree ("project_id","board_rank");--> statement-breakpoint
UPDATE "issues" SET "board_rank" = board_seed.n * 1024 FROM board_seed WHERE board_seed.id = "issues".id;
--> statement-breakpoint
DROP TABLE board_seed;
--> statement-breakpoint
-- A new issue, and one moved to another state without a place of its own,
-- goes to the top: below every rank in the project, so in any column.
CREATE FUNCTION place_issue_on_board() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.state_id = OLD.state_id OR NEW.board_rank IS DISTINCT FROM OLD.board_rank) THEN
    RETURN NEW;
  END IF;
  NEW.board_rank := coalesce(
    (SELECT min(board_rank) FROM issues WHERE project_id = NEW.project_id AND id <> NEW.id),
    1024
  ) - 1024;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER issue_board_rank BEFORE INSERT OR UPDATE OF state_id ON issues
FOR EACH ROW EXECUTE FUNCTION place_issue_on_board();
