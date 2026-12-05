ALTER TABLE "issues" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "issues_project_resolved_idx" ON "issues" USING btree ("project_id","resolved_at") WHERE "issues"."resolved_at" IS NOT NULL AND "issues"."deleted_at" IS NULL;
--> statement-breakpoint
CREATE FUNCTION maintain_issue_resolved_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.state_id = OLD.state_id AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM issue_states WHERE id = NEW.state_id AND trigger = 'finished') THEN
    NEW.resolved_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    -- For historical imports, keep a supplied source date or leave the date unknown.
    IF NEW.external_id IS NULL AND NEW.external_author_id IS NULL THEN
      NEW.resolved_at := COALESCE(NEW.resolved_at, NEW.created_at);
    END IF;
  ELSIF OLD.resolved_at IS NOT NULL THEN
    NEW.resolved_at := OLD.resolved_at;
  ELSIF NEW.resolved_at IS NULL AND NEW.state_id <> OLD.state_id
    AND NOT EXISTS (SELECT 1 FROM issue_states WHERE id = OLD.state_id AND trigger = 'finished') THEN
    NEW.resolved_at := statement_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER issue_resolved_at BEFORE INSERT OR UPDATE OF state_id, resolved_at ON issues
FOR EACH ROW EXECUTE FUNCTION maintain_issue_resolved_at();
--> statement-breakpoint
ALTER TABLE "integration_entities" ADD COLUMN "pending_transition" boolean DEFAULT false NOT NULL;
