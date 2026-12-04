# Outgoing webhooks in Spectron

| Contract | Spectron mapping |
| --- | --- |
| Issue and key | Drizzle `schema.issue` (`issues`). Use its existing text ID and `${project.key}-${issue.number}`. |
| Priority | `issue.priorityId` points at project-configurable `issue_priorities`. An explicit `bars-0` through `bars-4` icon supplies its rank. Otherwise, rank comes from the option name (table below). An unrecognized name retains its label with rank 0. For a change within one rank, the project's configured order supplies direction, then the name and ID break ties. |
| Status | `issue.stateId` points at `issue_states`; use the state's name and map its workflow trigger to a category (table below). |
| Assignees and reporter | `assigneeId` and `authorId` point to accounts. An imported `externalAssigneeId` or `externalAuthorId` may resolve to an account through `external_identities.local_user_id`; otherwise use the local external-identity ID with a null handle. A single assignee is represented as an array. `authorId` is the reporter. |
| Comment | `schema.issueComment` (`issue_comments`) has an optional parent and a typed JSON body. Render text as Markdown and typed mentions as `<@member-id>`. |
| Mention and account | Reuse canonical comment mention nodes (`{type: "mention", userId, label}`) and project membership. REST/CLI/MCP already support `<@member-id>` and `<@email>` for comments. Issue text has no existing parser. For plain `@name` in titles, descriptions, and comment text, resolve the unique case-insensitive single-token account display name, or a member ID, within the project. Skip Markdown code and emails. There is no account handle column. Emit the derived handle only when it is unambiguous and omit email from account fields. Filter setup also accepts the existing email and `me` selectors. |
| Project | `schema.project`; use ID, key and name. The API resolves project filters by ID or owned project key. |
| Labels, due date, watchers | `issue_tags` and `tags.name` supply labels; `issue.finishAt` supplies `due_date`. There are no issue watchers. |
| Links | Use the existing SPA route `${APP_URL}/#project/${projectId}/issues/${issueId}`. Comments use the issue route. Issue and mention API links use `${APP_URL}/api/v1/issues/${key}`; the comment link uses its issue's comment collection. Ping links to the app origin. |
| Actor | Browser tRPC writes act as the signed-in user. Public REST, CLI and MCP writes use `bot` with the authenticated account ID. Jira, Yandex Tracker, Sentry and Spectron agent automation use `system`. |
| Transactions and write paths | PostgreSQL with Drizzle and its SQL migration journal. Issue and comment services share domain transactions across tRPC and public REST/CLI/MCP. Jira, Tracker and Sentry have direct import transactions. Agent implementation updates call the issue service. Enqueue through the same transaction, after dependent rows such as labels are written. |
| Job runner | The API starts and stops in-process services for agents, Jira, Sentry and export sync. Follow that lifecycle with a database-backed delivery loop and a worker-only deployment command. Postgres supports `FOR UPDATE SKIP LOCKED` and commits outbox notifications with the transaction. |
| Auth | Spectron has project owners and members, with no instance-wide admin role. Endpoints are personal to a verified project owner and can receive only projects they currently own. Check ownership both when enqueueing and when sending or requeueing; omitting project filters covers the owner's projects. |

| Priority option | `priority` | `priority_rank` |
| --- | --- | ---: |
| No option / None | `none` | 0 |
| Low / Lowest | `low` | 1 |
| Normal / Medium | `medium` | 2 |
| High / Highest | `high` | 3 |
| Urgent / Critical | `urgent` | 4 |

Seeded defaults are Urgent, High, Normal and Low. Position alone does not determine the rank because users can reorder options.

| State trigger | `status_category` |
| --- | --- |
| `opened` | `open` |
| `in_progress`, `blocked` | `started` |
| `cancelled`, `finished` | `closed` |

Version 1.0 implements the six events marked v1 in the catalog. Generic `issue.updated` and its `changes` payload are reserved for 1.1. A title and description that newly mention the same user emit one event for that user, with the title taking precedence.
