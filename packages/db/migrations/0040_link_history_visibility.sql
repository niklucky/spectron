-- A link history entry naming another project's issue is only delivered to
-- members of both projects (`visibleTo`), like the link's own change: the
-- entry is hidden from members of one side.
CREATE OR REPLACE FUNCTION notify_flow_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record := COALESCE(NEW, OLD);
  affected_issue text;
  affected_project text;
  visible_to text;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'issues' THEN affected_issue := r.id; affected_project := r.project_id;
    WHEN 'agent_run_events', 'agent_run_inputs', 'agent_review_findings' THEN
      SELECT issue_id INTO affected_issue FROM agent_runs WHERE id = r.run_id;
    WHEN 'git_discussions', 'git_operations' THEN
      SELECT issue_id INTO affected_issue FROM agent_workspaces WHERE id = r.workspace_id;
    WHEN 'git_reply_drafts' THEN
      SELECT w.issue_id INTO affected_issue FROM git_discussions d
        JOIN agent_workspaces w ON w.id = d.workspace_id WHERE d.id = r.discussion_id;
    WHEN 'integration_records' THEN
      IF r.kind <> 'comment' THEN RETURN NULL; END IF;
      SELECT issue_id INTO affected_issue FROM issue_comments WHERE id = r.local_id;
    WHEN 'export_jobs' THEN
      IF r.action NOT IN ('comment.create', 'comment.update') THEN RETURN NULL; END IF;
      affected_issue := r.issue_id;
    WHEN 'issue_history' THEN
      affected_issue := r.issue_id;
      IF r.entity_type = 'link' THEN
        visible_to := COALESCE(r.changes->'link'->'after'->>'projectId', r.changes->'link'->'before'->>'projectId');
      END IF;
    ELSE affected_issue := r.issue_id;
  END CASE;
  IF affected_project IS NULL THEN
    SELECT project_id INTO affected_project FROM issues WHERE id = affected_issue;
  END IF;
  IF affected_project IS NOT NULL THEN
    IF visible_to IS NOT NULL AND visible_to <> affected_project THEN
      PERFORM pg_notify('spectron_flow', json_build_object(
        'projectId', affected_project, 'issueId', affected_issue, 'kind', TG_ARGV[0], 'visibleTo', visible_to
      )::text);
    ELSE
      PERFORM pg_notify('spectron_flow', json_build_object(
        'projectId', affected_project, 'issueId', affected_issue, 'kind', TG_ARGV[0]
      )::text);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
