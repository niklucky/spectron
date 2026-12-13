# Outgoing webhooks

Spectron sends signed JSON POST requests to receivers you configure. A verified project owner can manage their own endpoints with the CLI, the REST API, or MCP. Each endpoint can receive events only from projects its creator currently owns.

## Set up a receiver

Configure a public HTTPS URL and register it with Spectron. This example sends events that are high priority or relevant to Nik in the LA project.

~~~sh
spectron webhooks create --name grok-bot --url 'https://receiver.example/api/events' \
  --events issue.created,issue.priority_changed,issue.assigned,comment.created,mention.created \
  --project LA --min-priority high --user nik --match any
spectron webhooks test <endpoint-id> --wait
spectron webhooks deliveries <endpoint-id>
~~~

Save the returned signing secret in the receiver. Use the signature examples below to verify the exact bytes before parsing the body. The test command sends a signed ping even for a paused endpoint. With `--wait`, it waits up to 15 seconds for the first attempt and shows its HTTP status, duration, response snippet, and the signature sent.

Event types and projects are required matches when configured. By default, `--match all` requires both the priority and person filters when set. With `--match any`, either configured filter can match. The person matches `relevance.user_ids`, which may include the reporter, current assignee, or a mentioned user. Use `--events mention.created` with a person filter for mention-only routing. Changes to filters apply to future events.

## Events and envelope

| Type | When Spectron emits it |
| --- | --- |
| `issue.created` | Spectron creates or imports an issue. The payload includes its current snapshot. |
| `issue.priority_changed` | An issue's selected priority changes. The payload contains the new issue snapshot, both priorities and ranks, and the direction. |
| `issue.assigned` | Spectron adds an assignee or switches to another assignee. The payload includes the current assignees and who was added or replaced. |
| `issue.sprint_changed` | An issue joins or leaves a sprint: an edit, a Jira import, a closing sprint that carries it over, or a deleted sprint. The payload has the new issue snapshot, `added` and `removed`, and the issue's `sprints` now. |
| `sprint.started` | A sprint starts. The payload has the sprint and how many issues it holds. |
| `sprint.closed` | A sprint is closed. The payload has the sprint, its final counts, and `carried_over`: how many unfinished issues were added to which sprint. |
| `comment.created` | Spectron adds a comment. The payload includes the comment and a compact snapshot of its issue. |
| `mention.created` | Issue title, description, or comment text newly mentions a project member. The payload identifies the person, the source and a short excerpt. |
| `ping` | An endpoint owner tests a receiver. Spectron sends the event only to that endpoint. |

Issue snapshots include `data.issue.resolved_at`. Its value is null when the completion time is unknown or the issue is outside Done.

Issue snapshots also include `data.issue.sprints`, in every event that carries an issue: the sprints the issue is in as `{ "id", "name", "state" }`, with `state` `active`, `planned` or `closed`. The active sprint comes first, then planned ones, then closed ones from the latest; the list is empty for an issue in no sprint.

Sprint events have the sprint as their `subject` (`"type": "sprint"`) and this `data`:

~~~json
{
  "sprint": {
    "id": "…", "name": "Week 50", "state": "closed", "goal": "Ship sprints",
    "start_at": "2026-12-07T00:00:00.000Z", "end_at": "2026-12-11T23:59:59.000Z", "completed_at": "2026-12-11T16:02:11.000Z"
  },
  "issues": { "total": 7, "done": 4, "open": 2, "cancelled": 1 },
  "carried_over": { "count": 2, "to": { "id": "…", "name": "Week 51", "state": "planned" } }
}
~~~

`carried_over` is only in `sprint.closed`; `to` is null when nothing was moved. Each carried issue also gets its own `issue.sprint_changed`, sent before `sprint.closed`. Sprint events carry no priority and no people. A priority filter lets them through, as it does any event without a priority; a person filter never matches them, so an endpoint with `--user` receives them only with `--match any` and a priority filter set.

All events have the [version 1.0 envelope](../schemas/webhook-envelope-1.0.json). Use `type` for routing, `subject` for the primary resource, `context` for its project and parent issue when applicable, `links.html` to open Spectron, and `data` for the event-specific fields. Treat unknown fields and event types as forward-compatible additions. Endpoint settings accept major version `"1"`. The header and body give the full version being sent.

Use `relevance.priority_rank` for priority routing. Spectron uses 0 for none, 1 for low, 2 for medium, 3 for high, and 4 for urgent. Issue and comment snapshots use Spectron's IDs and issue keys. A person's `handle` can be null because Spectron uses account display names rather than registered handles. Plain `@nik` resolves to a matching single-token display name within the project. Comments also support Spectron's typed mentions, which are represented as `<@member-id>` in the Markdown payload. Edits emit only newly added mentions.

Events from the same mutation share a `correlation_id`. Each event has an independent `id` and a sequence that increases per subject type and ID. During an active attempt, Spectron holds other deliveries for that subject and endpoint. Retries and replays can still arrive out of sequence. Deduplicate by event `id` for at least 72 hours and handle older sequences as appropriate for your consumer.

## Verify signatures

| Header | Meaning |
| --- | --- |
| `Spectron-Signature` | `t=<Unix seconds>,v1=<HMAC-SHA256 hex>`. During rotation, the current signature comes first and the former signature follows as another `v1`. |
| `Spectron-Event-Id` | Stable event ID. The JSON body is byte-for-byte identical on retries and replays. |
| `Spectron-Event-Type` | The body’s `type`. |
| `Spectron-Delivery-Id` | Unique request attempt ID. The delivery log uses a separate, stable ID for the event and endpoint pair. |
| `Spectron-Spec-Version` | The body’s `spec_version`. |
| `Spectron-Attempt` | The attempt number, starting at 1 for each delivery. |
| `Content-Type` | `application/json`. |

Use the whole UTF-8 secret string, including `whsec_`, as the HMAC key. Hash the timestamp, a period, and the raw body bytes. Require a signature that matches in constant time and a timestamp within five minutes of the receiver's current time. Verify before parsing JSON.

### Node.js

~~~js
import { createHmac, timingSafeEqual } from "node:crypto";

function verifySpectronSignature(rawBody, header, secret, now = Math.floor(Date.now() / 1000)) {
  const parts = (header ?? "").split(",").map(part => part.trim());
  const timestamps = parts.filter(part => /^t=(0|[1-9]\d*)$/.test(part));
  const timestamp = timestamps[0]?.slice(2);
  if (timestamps.length !== 1 || parts.filter(part => part.startsWith("t=")).length !== 1) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(now - seconds) > 300) return false;
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(rawBody).digest();
  return parts.some(part =>
    /^v1=[a-f0-9]{64}$/.test(part) &&
    timingSafeEqual(expected, Buffer.from(part.slice(3), "hex"))
  );
}
~~~

### Python

~~~python
import hashlib
import hmac
import re
import time

def verify_spectron_signature(raw_body: bytes, header: str, secret: str, now=None) -> bool:
    parts = [part.strip() for part in (header or "").split(",")]
    times = [part[2:] for part in parts if part.startswith("t=")]
    if len(times) != 1 or not re.fullmatch(r"0|[1-9][0-9]{0,15}", times[0]):
        return False

    timestamp = times[0]
    now = int(time.time()) if now is None else now
    if abs(now - int(timestamp)) > 300:
        return False

    expected = hmac.new(
        secret.encode("utf-8"), timestamp.encode("ascii") + b"." + raw_body, hashlib.sha256
    ).hexdigest()
    return any(
        hmac.compare_digest(expected, part[3:])
        for part in parts if re.fullmatch(r"v1=[a-f0-9]{64}", part)
    )
~~~

## Manage endpoints and deliveries

Use `spectron webhooks --help` for the CLI commands. The CLI returns exit code `4` when you are signed out or your token is rejected. MCP tools use the `webhooks_` prefix. The REST API uses your Spectron personal access token in `Authorization: Bearer <token>`.

| Method | Path under `/api/webhooks` | Result |
| --- | --- | --- |
| GET, POST | `/endpoints` | List or create endpoints. Create returns the signing secret. |
| GET, PATCH, DELETE | `/endpoints/{id}` | Read, update or delete an endpoint. Deleting cancels pending deliveries. |
| GET | `/endpoints/{id}/secret` | Reveal the current and any still active former secret. Spectron records the access. |
| POST | `/endpoints/{id}/rotate-secret` | Rotate the secret. Pass `{"overlap_hours":24}` for overlap of up to 168 hours. |
| POST | `/endpoints/{id}/test?wait=true` | Queue a ping. With `wait=true`, return the first attempt when available. Limited to ten tests per minute per endpoint. |
| GET | `/endpoints/{id}/deliveries` | List deliveries. Accepts `status`, `limit` and `cursor`. Use `next_cursor` for the next page. |
| GET | `/deliveries/{id}` | Read one delivery and its attempt history. |
| POST | `/deliveries/{id}/redeliver` | Queue the original event body again. Its attempt count continues. |
| GET | `/event-types` | List event types and the current envelope version. |
| GET | `/stats` | Read your scoped counters, histogram buckets and pending backlog. |

For a create or update request, use `url`, `name`, `enabled`, `event_types`, `filter_min_priority`, `filter_projects`, `filter_user`, `filter_mode`, and optionally `extra_header` with `name` and `value`. Set optional filters or the extra header to `null` to remove them. Use `["*"]` for all events or a prefix wildcard such as `["issue.*"]`. The extra header can carry receiver credentials such as Authorization. Spectron masks it in settings and attempt logs and encrypts it with the signing secrets.

For `webhooks_create` and `webhooks_update` in MCP, use `min_priority`, `projects`, `user`, and `match` for the four filters. The other fields use the REST names.

The receiver should acknowledge an event with a 2xx response. Spectron allows 5 seconds to connect and 10 seconds for the full request, and it reads up to 64 KiB of response with a 2 KiB snippet in the log. Redirects fail the attempt. Most failures receive up to eleven retries over roughly a day. On 429 responses, Spectron honors a longer `Retry-After` up to an hour. HTTP 410 disables the endpoint and cancels other pending deliveries. A streak of 50 failures with the first more than 24 hours ago also disables it. Re-enabling clears the streak and resumes pending deliveries up to 72 hours old. To replay a delivery on a paused endpoint, queue it and re-enable the endpoint.

## Enable on the server

Apply the normal database migrations, generate a 32-byte key with `openssl rand -base64 32` and set `SPECTRON_WEBHOOK_ENCRYPTION_KEY`. Back up the key with the database credentials. Set `SPECTRON_WEBHOOKS_ENABLED=true` to enable management, event capture, and the delivery worker. The default installation runs the worker in the API process. To run it separately, set `SPECTRON_WEBHOOKS_WORKER_ENABLED=false` on the API and run `pnpm --filter @spectron/api webhooks:worker` with the same database, origin, encryption key, and network settings.

Enable `WEBHOOKS_STORE_ALL_EVENTS=true` for troubleshooting if you need to retain events that matched zero endpoints. Spectron retains attempts for 14 days and finished deliveries and their event bodies for 30 days. Pending deliveries keep their event body while queued.

The worker shares four concurrent requests across an instance and allows up to two per endpoint. If slow receivers occupy all four slots, deliveries to other endpoints wait for a slot to free up. Use `/api/webhooks/stats` to see the size and age of your pending backlog.

The server checks DNS when an endpoint is created, when its URL or private-network setting changes, and before each request. It connects to a validated IP while verifying TLS for the original hostname. In development you can allow HTTP loopback with `SPECTRON_WEBHOOKS_ALLOW_HTTP_LOCALHOST=true`. To permit an HTTPS private receiver, set `SPECTRON_WEBHOOKS_ALLOW_PRIVATE=true` and mark the endpoint with `--allow-private-network`. Both options are off in the default production deployment.
