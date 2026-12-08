# Yandex Tracker integration

## Implementation plan and scope

The integration builds on the Yandex Tracker v3 client from `spectron-prototype`, adapted to this repository's project permissions, issue model, migrations, and tRPC API. Jira and Yandex Tracker coexist in project settings and use the same project fields. Outbound operations target Yandex Tracker, as confirmed for this task.

1. Store one Tracker queue connection per project, with encrypted credentials and owner-only configuration.
2. Add project issue fields (Text, Date, Number, User), validated on every issue write.
3. Map remote statuses, priorities, issue types, users and fields to local project values. Fields can be ignored.
4. Import issues and comments, retain external identities, and update existing records on subsequent imports.
5. Push local issue creation/updates and comment creation/updates to Tracker; perform status changes through transitions.
6. Keep entity checkpoints for repeatability, concurrent sync exclusion, conflict reporting and explicit conflict resolution.

## Server setup

Apply migrations with `pnpm db:migrate`. Set `INTEGRATION_ENCRYPTION_KEY` in the API environment to a base64-encoded 32-byte key, generated with `openssl rand -base64 32`. The Compose API service forwards this variable. Keep the key stable and back it up alongside the database; changing it makes saved tokens unreadable.

Tracker uses a separate key because its AES encryption requires exactly 32 decoded bytes; Jira’s INTEGRATION_SECRET is a passphrase with a different format and derivation. Do not substitute one for the other.

OAuth tokens use AES-256-GCM with a random nonce. API responses never return stored tokens. Requests use the fixed `api.tracker.yandex.net` host, a 30-second timeout, and sanitized errors without remote response bodies or credentials.

## Project setup

Open **Project settings → Fields** to create optional issue fields. Each field belongs to its project. Its type is fixed after creation. Fill in values in the issue's **Issue** view. Text allows up to 100,000 characters, Number accepts finite decimals, Date requires a valid calendar date, and User must be a project member or a linked external identity. Changes are included in issue history.

Open **Project settings → Integrations**:

1. Select Yandex Tracker, choose Yandex Cloud / Identity Hub or Yandex 360, enter the organization ID, queue key and OAuth token. **Test connection** checks them without saving; **Connect Yandex Tracker** saves them.
2. The page then loads Tracker statuses, priorities, issue types, global/local fields and users on its own, on every visit; **Refresh Tracker options** reloads them. A connection with nothing mapped gets its name matches filled in, ready to check and save.
3. **Field mapping** is always editable; **Save** and **Discard** appear once something changed. Map statuses to project states; issues in a status without a state are skipped on import, and the page says how many statuses are left. Map priorities and users as needed. Send additional Tracker fields into project fields, or leave them ignored. **Create a state…**, **Create a priority…** and **Create a field…** in a row's picker add the option to the project right away, with an editable name and category or type, and select it. When unmapped values have a unique, type-compatible match by name, stable key or a common Russian/English alias, the page says how many and **Fill them in** applies them, marked **Suggested** until you change them. Explicit mappings and ignores are preserved; ambiguous matches remain unselected. Outbound mappings must be one-to-one, so a picker leaves out values taken by another row.
4. **Save** the mapping. Editing the connection with a blank token keeps the existing encrypted token. The organization and queue can be corrected before any records have synced, which clears the mapping. After sync, they are fixed to protect existing identities; use another project for another queue.
5. Under **Sync**, set **Automatic import** to every minute, every 5 or 15 minutes, every hour, or every day. The server runs the import using the saved mapping and shows the latest result under **Activity**. Use **Import** or **Push…** for a manual sync. Both list per-issue problems and keep successfully processed records if a later entity fails. Save any mapping changes before starting a manual sync.
6. The **Enabled** switch at the top pauses automatic import and export, cancels queued exports, and stops a running sync after the current issue. It keeps the connection, mappings, schedule, and issue links.

Use **Field mapping → Issue types** to map Tracker types to your project's issue types. The next manual or scheduled import fills blank types on matching issues, including issues that were already imported. Imports preserve assigned types. If a mapped project type is deleted, new issues of that type import with a blank type until you choose another mapping.

Unmapped authors import as the owner running the import. Unmapped assignees import as unassigned. Users are matched only through explicit mappings, never by creating accounts or guessing identities from display names. Imported creation dates are preserved. Issue titles exceeding the local 255-character limit are reported for correction rather than silently truncated.

## Sync semantics

The first scheduled import fetches the whole queue and resumes from its last completed page if it pauses for exports or the server restarts. Later runs find issues updated since the last complete queue scan, with a five-minute overlap. They save the list of matching issues before importing them, so they can also pick up where they left off. Issues that fail to import are retried separately, with delays that increase from five minutes to at most one day. If the owner who saved the schedule loses access, a current project owner can resume it by saving it again. A manual import always visits the whole queue. Imports include issues, comments, and attachments, and use their original creation dates in Spectron history. A repeat import corrects creation dates for previously imported records. Attachments removed from an issue in Spectron stay removed on repeat imports. Export supports On save and By schedule under Sync → Export, and manual Push sends local issues and comments that changed since their checkpoint, including unlinked local issues. Automatic export supports worklog creation and deletion. See [automatic export setup and recovery](export-sync.md).

Issue and comment identities are namespaced by integration. Comments also include the remote issue ID because comment IDs can repeat across issues. `externalId` is present on projects, users, states, priorities, fields, issues and comments; issues also have `externalKey`. Tracker status, priority and field links are stored only in its mappings, preserving Jira’s option external IDs. User mappings are authoritative per integration; the optional user-level external ID is informational.

An import does not overwrite unsynced local edits. A push does not overwrite remote edits that happened after the checkpoint, and issue PATCH requests include Tracker's current version. Conflicts are reported. After reviewing them, the owner can switch **If an issue changed on both sides** from **Report it** to **Overwrite** to select the source of truth: import replaces local values with Tracker values, and push replaces Tracker values with local values. An overwriting run asks for confirmation, and the choice goes back to **Report it** afterwards.

Manual and scheduled imports also import worklogs. A manual import backfills worklogs across the queue. Scheduled imports revisit linked issues in batches because editing a worklog may leave the issue's update time unchanged. Tracker-originated entries keep their worker, start time, duration, description, and original creation date. Imports apply Tracker edits and deletions to those entries and report simultaneous local edits. Entries originally exported from Spectron keep their local worker and values.

A stable Tracker `unique` value identifies outbound issue creation, allowing a retry to recover a created issue through Tracker’s `_findByUnique` endpoint when its response was lost. Outbound comments contain only the message text. Their remote IDs and author-preservation flags are stored locally. A lost create response can result in a duplicate on retry; this is accepted to keep visible sync metadata out of comments. Legacy HTML markers remain recognized on import and recovery, and are removed when a comment is next edited and pushed. This is application-level recovery, not a distributed transaction. Checkpoints are saved before status transitions so unavailable transitions can be retried without creating another issue. A project has one active sync at a time across API processes; two database-wide session advisory-lock slots bound Tracker sync across API replicas. A sync holds one pooled lock connection without an open transaction; per-entity writes use short transactions, so at most four pooled connections are used by the two active Tracker runs.

Run manual sync with the settings page open. Scheduled imports and automatic exports run in the API server. Large manual syncs may exceed a deployment's HTTP request timeout. After an interrupted request, retry once the active run has finished. Already committed identities are reused.

## Verification

- `pnpm typecheck`
- `pnpm --filter @spectron/app build`
- `pnpm test:integrations` (requires local PostgreSQL, or `TEST_DATABASE_URL`)
- Existing issue and comment regression suites

The integration tests use an isolated disposable PostgreSQL database and a fake Tracker API. They cover encrypted credential storage, permissions, field validation, import updates, external IDs, repeated syncs, issue/comment creation and updates, lost-response recovery, and conflicts. Browser checks cover the settings form, field creation and saving decimal field values. Live credentials are needed to validate the target organization's permissions and workflow-specific transition requirements.

The issue-recovery endpoint follows the [official Yandex Python client](https://github.com/yandex/yandex_tracker_client/blob/master/yandex_tracker_client/collections.py).

Protocol references: [issue creation](https://yandex.ru/support/tracker/en/api-ref/issues/create-issue), [issue updates and version checks](https://yandex.ru/support/tracker/en/api-ref/issues/patch-issue), [comment pagination](https://yandex.ru/support/tracker/en/api/issues/get-comments), and [status transitions](https://yandex.ru/support/tracker/en/api/issues/new-transition).

### Imported authors

Issue and comment authors retain their Tracker identity, including users without a local account. Explicit user mappings associate those identities with project members; the person running an import is recorded as the import actor, never used as a substitute author. Existing imported records have their attribution corrected on the next import, including when remote content has not changed. Locally authored comments exported to Tracker retain their local authorship.

Migration `0017` adds Tracker-scoped external identities. Apply it with `pnpm db:migrate` before running the updated server. The `repairAuthors` service operation can repair a single linked issue's attribution by reading Tracker without importing content or exporting changes.
