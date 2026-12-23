# Spectron public API (v1)

REST API for agents, scripts and the [CLI](cli.md). Base URL: `https://<your-spectron>/api/v1`. Agents that speak MCP can use the [MCP server](mcp.md) instead, which offers the same operations as tools and signs in with OAuth.

## Authentication

Create a personal access token in **AI connections & agents → API tokens**. Send it on every request:

```
Authorization: Bearer spk_…
```

A token acts as you in every project you belong to. Only accounts with a verified email can create tokens, and tokens stop working if the account is not verified. Browser session cookies are not accepted on `/api/v1`. Revoked or expired tokens get `401`.

## Conventions

- **Issues** are addressed by their Spectron key (`SP-12`, case-insensitive) or id. Imported Jira keys are returned as `jiraKey` for reference only and cannot be used to address issues.
- **Projects** are addressed by key (`SP`) or id.
- **People** are addressed by member id, email, or `me`. `GET /projects/{project}` lists members.
- **Statuses, priorities, types and tags** are addressed by name (case-insensitive) or id. Unknown names return `422` with the available names.
- **Sprints** are addressed by name (case-insensitive), id, or `active` for the project's running sprint. When a name repeats, an open sprint wins over closed ones. A Jira import can leave two sprints running; `active` then names the one that started first, and a search with `sprint=active` returns the issues of both.
- **Dates**: send ISO dates (`2026-12-10`) or date-times (`2026-12-10T09:00:00Z`). A date-only value means midnight UTC. Responses always use full ISO date-times.
- **Date filters**: `…After` is inclusive (`>=`), `…Before` is exclusive (`<`).
- **Errors**: `{ "error": { "code": "…", "message": "…" } }`. Codes are `400` for a malformed request, `401` for auth, `404` when something is not found or not visible to you, `409` for a conflict, `413` when a file is too large, and `422` for a rejected value.
- **Pagination**: list responses include `nextCursor`. Pass it back as `?cursor=` and stop when it is `null`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/me` | You, the token in use, and your projects |
| GET | `/projects` | Projects you belong to |
| GET | `/projects/{project}` | Statuses, priorities, types, tags, sprints, custom fields, members |
| GET | `/projects/{project}/sprints` | Sprints with their progress; `?state=planned\|active\|closed\|open`, `?limit=` |
| POST | `/projects/{project}/sprints` | Create a planned sprint |
| GET | `/projects/{project}/sprints/{sprint}` | One sprint with its progress and burndown |
| PATCH | `/projects/{project}/sprints/{sprint}` | Rename it, or change its goal or dates |
| POST | `/projects/{project}/sprints/{sprint}/start` | Start a planned sprint |
| POST | `/projects/{project}/sprints/{sprint}/close` | Close the active sprint, optionally carrying unfinished issues over |
| DELETE | `/projects/{project}/sprints/{sprint}` | Delete a sprint; its issues stay |
| GET | `/issues` | Search issues (filters below) |
| POST | `/issues` | Create an issue |
| GET | `/issues/{issue}` | Issue with description, tags, sprints, custom fields and links |
| PATCH | `/issues/{issue}` | Update fields, including status |
| POST | `/issues/{issue}/reorder` | Move it up or down its board column: `{ "above": "SP-3" }` ([board order](#board-order)) |
| GET | `/issues/{issue}/comments` | Top-level comments, or replies with `?parentId=` |
| POST | `/issues/{issue}/comments` | Comment, with mentions and attachments |
| GET | `/issues/{issue}/links` | Linked issues |
| POST | `/issues/{issue}/links` | Link another issue: `{ "target": "SP-13" }` |
| DELETE | `/issues/{issue}/links/{other}` | Remove the link to `{other}` (its key) |
| GET | `/issues/{issue}/attachments` | Files attached to the issue |
| POST | `/issues/{issue}/attachments?filename=…` | Upload the request body and attach it |
| POST | `/issues/{issue}/attachments` | Attach an uploaded file: `{ "fileId": "…" }` |
| POST | `/projects/{project}/files?filename=…` | Upload a file without attaching it (for comments) |
| GET | `/projects/{project}/files/{fileId}` | Download a file (`?download=1` forces attachment) |

### Search issues

`GET /issues` query parameters, all optional:

| Parameter | Example | Notes |
|---|---|---|
| `project` | `SP,OPS` | Default: all your projects |
| `status` | `In progress,Blocked` | Status names or ids |
| `statusCategory` | `opened,in_progress` | `opened`, `in_progress`, `blocked`, `cancelled`, `finished` |
| `assignee` | `me`, `none`, email or id | |
| `sprint` | `active`, `none`, name or id | `active`: in a running sprint. `none`: in no planned or active sprint (closed sprints are history). A name or id: in that sprint |
| `q` | `login` | Case-insensitive title search |
| `createdAfter` / `createdBefore` | `2026-11-01` | |
| `updatedAfter` / `updatedBefore` | `2026-11-20T00:00:00Z` | |
| `resolvedAfter` / `resolvedBefore` | `2026-11-20T00:00:00Z` | Completion time. After is inclusive and Before is exclusive. |
| `dueAfter` / `dueBefore` | `2026-12-01` | Due date (“Finish at / deadline”) |
| `startAfter` / `startBefore` | `2026-12-01` | |
| `sort` | `-updated` | `created`, `updated`, `due`, `start`, `key`, `rank` (board order); prefix `-` for descending. Undated issues sort last |
| `limit` | `50` | 1–200, default 50 |
| `cursor` | | From `nextCursor` |

Deleted issues are excluded.

### Issue fields

`POST /issues` requires `project` and `title`. `PATCH` accepts any subset of the fields below. Send `null` to clear a field.

```json
{
  "title": "Ship the public API",
  "description": "Markdown text",
  "status": "In progress",
  "priority": "High",
  "type": "Task",
  "assignee": "me",
  "parent": "SP-1",
  "tags": ["backend"],
  "sprints": ["active"],
  "startAt": "2026-12-01",
  "dueAt": "2026-12-10",
  "estimateSeconds": 7200
}
```

`parent` is looked up within the issue's own project, so a key prefix shared by several projects is not ambiguous here.

`sprints` replaces the issue's sprints: an issue can be in several, for example the closed sprint it was carried over from and the one it is planned in now. Send `[]` to take it out of all of them. Sprints themselves are managed with the [sprint endpoints](#sprints).

On create you can also send `"attachments": ["<fileId>", …]`, using ids from an upload.

On `PATCH`, only the fields you send are written. Add `"expectedUpdatedAt"` (the issue's `updatedAt`) to get `409` if someone changed the issue since you read it.

Response shape (abridged):

```json
{
  "id": "…", "key": "SP-12", "jiraKey": "OLD-345",
  "project": { "id": "…", "key": "SP" },
  "title": "…",
  "status": { "id": "…", "name": "In progress", "category": "in_progress" },
  "priority": { "id": "…", "name": "High" },
  "type": null,
  "assignee": { "id": "…", "name": "Alice", "email": "alice@example.com" },
  "author": { "id": "…", "name": "Bob", "email": "bob@example.com" },
  "parent": { "id": "…", "key": "SP-1" },
  "startAt": null, "dueAt": "2026-12-10T00:00:00.000Z", "estimateSeconds": null,
  "boardRank": -3072,
  "sprints": [{ "id": "…", "name": "Week 50", "state": "active" }],
  "createdAt": "…", "updatedAt": "…", "resolvedAt": null, "deletedAt": null,
  "url": "https://…/#project/…/issues/…"
}
```

`GET /issues/{issue}` also returns `description`, `tags` (names), `fields` (custom fields by name) and `links` (below). Search results leave these out; read the issue for them.

`sprints` lists the issue's sprints with `state` `active`, `planned` or `closed`: the active one first, then planned, then closed from the latest. `GET /projects/{project}` returns the project's sprints in the same order, with `goal`, `startAt`, `endAt` and `completedAt`.

Imported people who have not joined Spectron yet appear with their external id and `"email": null`.

### Sprints

```json
POST /projects/SP/sprints
{ "name": "Week 51", "goal": "Sprint reports", "startAt": "2026-12-14", "endAt": "2026-12-18" }
```

Only `name` is required. A date without a time means the whole day in UTC: the sprint starts at `00:00:00` and ends at `23:59:59`. A date-time is kept as sent. `PATCH` takes the same fields and writes only those you send; `null` clears a date.

`{sprint}` in a path is a sprint's id, its name, or `active`. A project runs one sprint at a time: `POST …/start` on a planned sprint is refused with `422` while another one is active. Add issues to a sprint with `sprints` on the issue, before or after it starts.

```json
POST /projects/SP/sprints/active/close
{ "moveUnfinishedTo": "Week 51" }
```

Closing keeps every issue in the sprint, as its record. With `moveUnfinishedTo` (a planned sprint), issues that are not done or cancelled are also added to that sprint; the body can be left out to move nothing. The response is the closed sprint with `carriedOver: { "count": 2, "to": { "id": "…", "name": "Week 51" } }`.

Sprints are returned as:

```json
{
  "id": "…", "name": "Week 50", "state": "active", "goal": "Ship sprints",
  "startAt": "2026-12-07T00:00:00.000Z", "endAt": "2026-12-11T23:59:59.000Z", "completedAt": null,
  "issues": { "total": 7, "done": 3, "open": 4, "cancelled": 0 },
  "estimateSeconds": { "total": 144000, "done": 36000, "open": 108000 }
}
```

`issues` and `estimateSeconds` tell how much of the sprint is done. A closed sprint keeps them as they were when it was closed: an issue that was carried over and finished later still counts as `open` in it. `estimateSeconds` leaves out cancelled issues. In a sprint from Jira, work that Jira completed before the close counts as `done` even if it was imported after. For issues imported after their sprint was closed, the recorded completion time decides; without one, an issue that is also in a later sprint counts as `open`.

`GET /projects/{project}/sprints` returns `{ "sprints": […], "total": n }`: the active sprint first, then planned ones, then closed ones from the latest. `state=open` is planned and active together.

`GET /projects/{project}/sprints/{sprint}` adds `burndown`, or `null` for a sprint that has not started:

```json
"burndown": {
  "startScope": 5, "added": 2, "approximate": false,
  "days": [
    { "date": "2026-12-07", "remaining": 5, "ideal": 4 },
    { "date": "2026-12-08", "remaining": 6, "ideal": 3 },
    { "date": "2026-12-11", "remaining": null, "ideal": 0 }
  ]
}
```

`remaining` is the number of issues still open at the end of that day (UTC), and `null` for days that have not come. `ideal` is a straight line from `startScope` to zero at the planned end, and `null` when the sprint has no end date. `startScope` is what was open when the sprint started; `added` counts issues that joined later. Done and cancelled issues both leave `remaining`. `approximate` is `true` when some issue has no recorded completion time (older imports, cancelled issues) and its last update was used instead. Issues removed from a sprint are not part of its history.

### Board order

Cards in a board column are in the order people put them, and `boardRank` is each issue's place in its column: lower is higher up, and on equal ranks the newer issue comes first. Compare ranks only within one status. `GET /issues?project=SP&status=Todo&sort=rank` lists a column top to bottom.

```bash
POST /issues/SP-12/reorder
{ "above": "SP-3" }
```

Send one of `above` or `below` (an issue in the same status: key or id, looked up in the issue's project), or `to`: `"top"` or `"bottom"`. It returns the issue. Nothing else changes: `updatedAt` stays, and no history, webhook or Jira/Tracker export follows. A new issue, and one moved to another status, goes to the top of its column. Done and cancelled columns list their latest issues first, so their issues return `422` here, as does a neighbour in another status.

### Comments and mentions

```json
POST /issues/SP-12/comments
{ "body": "Ready for review <@alice@example.com>", "parentId": null, "attachments": ["<fileId>"] }
```

Write `<@email>` or `<@member-id>` to mention a project member. Mentioned people see the issue as a mention in Flow. Responses return mentions as `<@member-id>`, plus a `mentions` list with names. Set `parentId` to reply in a thread.

### Links

```json
POST /issues/SP-12/links
{ "target": "SP-13" }
```

Links connect two issues and read from both ends. The issues can be in different projects, as long as you are a member of both. `target` is looked up in the issue's own project first, then in your other projects; if several of them use the same key, send the issue id. Links made in Spectron have no type: they are "related" from both sides. Links imported from Jira keep Jira's wording for each side (`SP-12` "blocks" `SP-13`, which "is blocked by" `SP-12`), stay within one project and can only be changed in Jira. Linking issues that are already linked, an issue to itself, a deleted issue or an issue in an archived project returns `422`. An issue in a project you aren't a member of returns `404`, like any missing issue.

Each link, as seen from the issue you read:

```json
{
  "id": "…",
  "issue": { "id": "…", "key": "SP-13", "project": { "id": "…", "key": "SP" }, "title": "…", "status": { "id": "…", "name": "Todo", "category": "opened" }, "url": "…" },
  "jira": null,
  "label": null,
  "fromJira": false
}
```

- `issue` is the other Spectron issue, with its `project`. Links to deleted issues, and links to issues in projects you aren't a member of, are left out.
- `jira` replaces `issue` when the other end is a Jira issue that isn't imported: `{ "key": "OLD-9", "title": "…", "status": "To Do", "done": false }`. `title` and `status` are only known for issues in the connected Jira project.
- `label` is Jira's wording from this side, such as `"blocks"`, or `null` for links made in Spectron.
- `fromJira` links can't be removed here. A link made in Spectron stays `fromJira: false` after Jira export sends it to Jira.

`DELETE /issues/SP-12/links/SP-13` removes the link between the two issues, whichever side made it and whichever project the other issue is in. It returns the issue's remaining `{ "links": [...] }`. `{other}` is looked up like `target`. For a Jira issue that isn't imported, use its Jira key. If two issues are linked both in Spectron and in Jira, only the Spectron link is removed. Two issues that aren't linked return `404`, and links from Jira return `422`.

### Files

```sh
# Upload and attach in one step
curl -X POST -H "Authorization: Bearer $SPECTRON_TOKEN" \
  --data-binary @screenshot.png \
  "$SPECTRON_URL/api/v1/issues/SP-12/attachments?filename=screenshot.png"

# Upload for a comment, then reference the returned id
curl -X POST -H "Authorization: Bearer $SPECTRON_TOKEN" \
  --data-binary @trace.log "$SPECTRON_URL/api/v1/projects/SP/files?filename=trace.log"
```

The server detects the content type from the bytes. Each file's size is capped by the server's `FILES_MAX_BYTES`.

## Examples

```sh
export SPECTRON_URL=https://app.example.com SPECTRON_TOKEN=spk_…
auth=(-H "Authorization: Bearer $SPECTRON_TOKEN")

# My open work, soonest due first
curl "${auth[@]}" "$SPECTRON_URL/api/v1/issues?assignee=me&statusCategory=opened,in_progress&sort=due"

# Issues updated this week in SP
curl "${auth[@]}" "$SPECTRON_URL/api/v1/issues?project=SP&updatedAfter=2026-11-23"

# Move an issue to review and comment
curl -X PATCH "${auth[@]}" -H 'content-type: application/json' \
  -d '{"status":"In review"}' "$SPECTRON_URL/api/v1/issues/SP-12"
curl -X POST "${auth[@]}" -H 'content-type: application/json' \
  -d '{"body":"PR is up: https://github.com/acme/app/pull/42"}' \
  "$SPECTRON_URL/api/v1/issues/SP-12/comments"
```

## Behaviour notes

- Writes go through the same services as the app, including links. History, validation, read state and Jira/Tracker export all behave as if you had made the edit in the UI. History is attributed to the token's owner.
- Status changes are plain field updates. Spectron does not restrict which status can follow which.

Project owners can manage [outgoing webhooks](webhooks.md) for issue and comment events.
