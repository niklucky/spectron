## Put board cards in your own order

Drag a card up or down its column to put it where it belongs. It stays there, even when the issue gets a comment or an edit later, and its priority and everything else stay as they were. A card dropped into another column lands where you drop it. On a phone, hold a card and choose the top or bottom of its column. Done and Cancelled still show their latest issues first.

Agents can do the same with the `reorder_issue` MCP tool, `spectron issue reorder SP-12 --above SP-3`, or `POST /api/v1/issues/{issue}/reorder`. Searching with `sort=rank` lists a column in board order.

## Sync an issue with Yandex Tracker from the issue itself

**Sync with Yandex Tracker** in an issue's ⋯ menu now works both ways: it first brings in what changed in Tracker (title, status, fields, comments, attachments, worklogs), then sends what changed here, including comments and worklogs that haven’t reached Tracker yet. If the issue changed on both sides since the last sync, nothing is replaced until you choose **Keep mine** or **Keep Tracker’s**.

## Bring GlitchTip errors in as issues

Projects that use a self-hosted GlitchTip can connect it in **Project settings → Integrations → GlitchTip** with an API token. Issues your GlitchTip alerts name arrive here as issues, and resolving them on either side resolves them on the other.

## Smaller improvements

- Board columns now follow the order you set for statuses in project settings. Before, the board grouped statuses by type (open, in progress, blocked, finished, cancelled) and used your order only within each group.
- When an issue that came from Sentry or GlitchTip is closed or cancelled in Jira or Yandex Tracker, the error is now marked resolved or ignored there too. Before, only a status change made in Spectron got back to them.
