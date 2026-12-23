# Spectron MCP server

Agents such as Claude Code, Codex or Cursor can work with Spectron issues through MCP. The server is at:

```
https://<your-spectron>/api/mcp
```

It offers the same operations as the [REST API](api.md), with the same rules: Spectron keys (`SP-12`), names for statuses and other options, emails or `me` for people, and `<@email>` mentions.

## Connecting

### Sign in with OAuth (recommended)

Add the server URL to your client. On first use it opens a browser window: you sign in to Spectron and approve the app. Nothing to copy or paste.

```sh
claude mcp add --transport http spectron https://<your-spectron>/api/mcp
```

Other clients take the same URL in their "remote MCP server" or "HTTP MCP" settings.

The consent screen shows the address the app returns you to. Only approve requests you started yourself. Connecting needs an account with a verified email.

### Personal access token

For clients without OAuth support, or for scripts, send a [personal access token](api.md#authentication) as a header:

```sh
claude mcp add --transport http spectron https://<your-spectron>/api/mcp \
  --header "Authorization: Bearer spk_…"
```

### Disconnecting

Apps you approved are listed under **AI connections & agents → API tokens → Connected apps**. **Disconnect** revokes an app's access immediately, including access tokens that haven't expired yet. Reconnecting later starts a fresh connection; tokens from before stay revoked. Personal access tokens are revoked on the same page.

## Tools

| Tool | Purpose |
|---|---|
| `whoami` | You and your projects |
| `list_projects` | Projects you belong to |
| `get_project` | Statuses (with categories), priorities, types, tags, sprints, custom fields and members |
| `search_issues` | Filter by project, status, status category, assignee, sprint, title, external issue key, and creation, update, completion, due and start dates. Supports sorting and cursors |
| `get_issue` | Issue with description, tags, sprints, custom fields and linked issues |
| `create_issue` | Create an issue |
| `update_issue` | Change fields, including status. `null` clears a field |
| `reorder_issue` | Move an issue up or down its board column (`above`, `below`, or `to` top or bottom); nothing else changes |
| `list_sprints` | A project's sprints with dates, goal and progress. `state` narrows to `planned`, `active`, `closed` or `open` |
| `get_sprint` | One sprint with its progress and burndown |
| `create_sprint` | Create a planned sprint: name, and optionally goal and dates |
| `update_sprint` | Rename a sprint, or change its goal or dates |
| `start_sprint` | Start a planned sprint. One sprint runs at a time |
| `close_sprint` | Close the active sprint. `moveUnfinishedTo` also adds its unfinished issues to a planned sprint |
| `link_issues` | Link two issues by key, in one project or across your projects |
| `unlink_issues` | Remove the link between two issues, given both keys. Links from Jira can only change in Jira |
| `list_comments` | Comments, or one thread's replies |
| `add_comment` | Comment, with `<@email>` mentions, replies and attachments |
| `list_attachments` | Files on an issue |
| `read_file` | Read an attached file: text as text, images as images, anything else as base64 (up to 3 MB) |
| `upload_file` | Upload a base64 file (up to 3 MB) to an issue, or to a project for use in a comment |

To find an issue by its integration key, call `search_issues` with
`{"externalKey":"TPTIKETS-308"}`. The match is exact and case-insensitive.
If multiple projects use the same external key, add a `project` filter.
Issue responses expose the integration key as `externalKey`.
`get_issue` accepts the Spectron key or id returned by the search.

For this iteration's work, call `search_issues` with `{"sprint":"active"}`. `"none"` finds issues in no planned or active sprint, and a sprint's name or id finds that sprint's issues. Issue responses list `sprints` with their state, and `create_issue` and `update_issue` accept `sprints` (names, ids or `"active"`; an issue can be in several).

To run an iteration: `create_sprint` with `{"project":"SP","name":"Week 51","startAt":"2026-12-14","endAt":"2026-12-18"}`, add issues with `update_issue` and `{"sprints":["Week 51"]}`, then `start_sprint`. `get_sprint` with `{"project":"SP","sprint":"active"}` returns its progress and `burndown`: the issues still open at the end of each day next to the ideal pace. `close_sprint` with `{"moveUnfinishedTo":"Week 52"}` carries the unfinished issues over. A closed sprint keeps its `issues` and `estimateSeconds` as they were when it was closed, so they report what it delivered. A sprint is named by its id, its name or `"active"`; dates without a time mean the whole day in UTC. Deleting a sprint is done in the app, the REST API or the CLI.

Board columns are in the order people put them. `reorder_issue` with `{"issue":"SP-12","above":"SP-3"}` puts SP-12 right above SP-3 (both in the same status), and `{"issue":"SP-12","to":"top"}` sends it to the top. It changes nothing else: no history, no new `updatedAt`. Issue responses carry `boardRank` (lower is higher up, within one status), and `search_issues` with a `status` and `{"sort":"rank"}` lists a column top to bottom. Done and cancelled columns show their latest issues first and can't be reordered.

Use `resolvedAfter` (inclusive) and `resolvedBefore` (exclusive) to report on completions. Issue responses include `resolvedAt`, which is null when the completion time is unknown or the issue is outside Done.

When something goes wrong, a tool returns a readable error (for example `invalid_input: Unknown status "Shipped". Available: …`), so the agent can correct the call and retry.

## How it works

- Spectron is its own OAuth 2.1 authorization server, built on Better Auth's MCP plugin.
- Clients discover it from the `401` challenge, which points to `/.well-known/oauth-protected-resource/api/mcp`. That document names the authorization server at `/api/auth`.
- Clients identify themselves in one of two ways:
  - with a [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/), as in the MCP 2026-07-28 spec
  - by dynamic client registration, for older clients
- Either way, a person must sign in and approve the client.
- Access tokens:
  - are short-lived (1 hour) JWTs bound to the `/api/mcp` audience, refreshed with refresh tokens (30 days)
  - are verified in-process
  - may be DPoP-bound (RFC 9449); bound tokens need a fresh proof on every request
  - only work while the person's email is verified and the app is still connected, and only if they were issued for the current connection
- Writes go through the same services as the app. History, validation and Jira export are unchanged, and edits are attributed to the person.
- Both MCP protocol generations are served: 2026-07-28, and the 2025 stateless HTTP transport.
- Requests from a browser must come from Spectron's own origin. Native and server-side clients send no `Origin` and are unaffected.
- Registrations may not set `backchannel_logout_uri` or `jwks_uri`, since the server would fetch those URLs. MCP clients are public clients and need neither.
- The OAuth provider's own client, consent, logout, UserInfo and introspection endpoints are switched off. Spectron manages connected apps itself.

Project owners can manage [outgoing webhooks](webhooks.md) for issue and comment events.
