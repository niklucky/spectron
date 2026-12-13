-- Rebuilds sprints from what Jira imports already stored.
--
-- Before sprints existed, Jira's Sprint field could only be imported into a JSON
-- project field, so each imported issue carries the list of sprints it was in:
--   [{"id": 385, "name": "05.08-09.08.2024", "state": "closed", "boardId": 4,
--     "goal": "", "startDate": "…", "endDate": "…", "completeDate": "…"}, …]
-- This turns those lists into sprints, puts the issues in them, and points the
-- field's Jira mapping at Sprints so later imports keep them current. The JSON
-- field and its values are left as they are.
--
-- A JSON field counts only when every item of every list in it is a Jira sprint.
-- The same sprint can read differently on issues imported at different times
-- (still active on one, closed on another): the furthest state wins, then the
-- issue updated last. States are read in any case, as the import reads them.
-- Running it again changes nothing.
WITH listed AS (
  SELECT i.project_id, i.id AS issue_id, i.updated_at, f.id AS field_id, f.external_id AS jira_field, item.value AS sprint
  FROM issues AS i
  JOIN project_fields AS f ON f.project_id = i.project_id AND f.type = 'json' AND f.external_id IS NOT NULL AND f.deleted_at IS NULL
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(i.field_values -> f.id) = 'array' THEN i.field_values -> f.id ELSE '[]'::jsonb END
  ) AS item(value)
),
sprint_fields AS (
  SELECT project_id, field_id, jira_field
  FROM listed
  GROUP BY project_id, field_id, jira_field
  HAVING bool_and(
    jsonb_typeof(sprint) = 'object'
    AND jsonb_typeof(sprint -> 'id') = 'number'
    AND jsonb_typeof(sprint -> 'name') = 'string' AND btrim(sprint ->> 'name') <> ''
    AND lower(sprint ->> 'state') IN ('future', 'active', 'closed')
    AND sprint ? 'boardId'
  )
),
ranked AS (
  SELECT DISTINCT ON (l.project_id, l.sprint ->> 'id')
    l.project_id, l.sprint ->> 'id' AS external_id, l.sprint
  FROM listed AS l
  JOIN sprint_fields AS f ON f.project_id = l.project_id AND f.field_id = l.field_id
  ORDER BY l.project_id, l.sprint ->> 'id',
    array_position(ARRAY['future', 'active', 'closed'], lower(l.sprint ->> 'state')) DESC,
    l.updated_at DESC
),
created AS (
  INSERT INTO sprints (id, project_id, external_id, name, goal, state, start_at, end_at, completed_at)
  SELECT
    substr(translate(encode(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', 'ab'), 1, 21),
    project_id,
    external_id,
    left(btrim(sprint ->> 'name'), 120),
    left(btrim(coalesce(sprint ->> 'goal', '')), 2000),
    CASE lower(sprint ->> 'state') WHEN 'future' THEN 'planned' ELSE lower(sprint ->> 'state') END,
    CASE WHEN sprint ->> 'startDate' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}' THEN (sprint ->> 'startDate')::timestamptz END,
    CASE WHEN sprint ->> 'endDate' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}' THEN (sprint ->> 'endDate')::timestamptz END,
    CASE WHEN lower(sprint ->> 'state') = 'closed' AND sprint ->> 'completeDate' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}'
      THEN (sprint ->> 'completeDate')::timestamptz END
  FROM ranked
  ON CONFLICT (project_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
  RETURNING id, project_id, external_id
),
joined AS (
  -- The time each issue joined is not in the data, so it stays unknown.
  INSERT INTO issue_sprints (project_id, issue_id, sprint_id, added_at)
  SELECT DISTINCT l.project_id, l.issue_id, c.id, NULL::timestamptz
  FROM listed AS l
  JOIN sprint_fields AS f ON f.project_id = l.project_id AND f.field_id = l.field_id
  JOIN created AS c ON c.project_id = l.project_id AND c.external_id = l.sprint ->> 'id'
  ON CONFLICT DO NOTHING
  RETURNING issue_id
)
UPDATE jira_integrations AS j
SET mappings = jsonb_set(j.mappings, ARRAY['fields', f.jira_field], '"issue:sprints"'::jsonb)
FROM sprint_fields AS f
WHERE j.project_id = f.project_id
  AND j.mappings -> 'fields' ->> f.jira_field = f.field_id;
