import { and, eq, sql } from "drizzle-orm";
import { schema as s, type Database } from "@spectron/db";
import type { IssueTrigger, SentryStatus } from "@spectron/shared";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The Sentry status that matches a Spectron state's category. */
export function sentryStatusFor(trigger: IssueTrigger): SentryStatus {
  return trigger === "finished" ? "resolved" : trigger === "cancelled" ? "ignored" : "unresolved";
}

/**
 * Called by local mutation services, inside the same transaction as the save,
 * after an issue moved to another state. Queues the matching status for Sentry
 * when the issue came from Sentry and Sentry doesn't already have it.
 * It never touches `lockedUntil`, so a send in progress finishes before the next starts.
 * Changes that arrive from Sentry write the issue directly and never call this,
 * so a status never echoes back.
 */
export async function queueSentryStatus(tx: Tx, issueId: string, stateId: string) {
  // Also while disconnected: the newest local status replaces an older queued one,
  // and goes out once the integration is connected again.
  const [link] = await tx
    .select({ link: s.sentryIssue })
    .from(s.sentryIssue)
    .where(eq(s.sentryIssue.issueId, issueId))
    .for("update");
  if (!link) return;
  const [state] = await tx.select({ trigger: s.issueState.trigger }).from(s.issueState).where(eq(s.issueState.id, stateId));
  if (!state) return;
  const status = sentryStatusFor(state.trigger);
  const { pendingStatus, remoteStatus } = link.link;
  // Nothing queued and Sentry already has it. With a change queued or on its way,
  // the newest status always goes out, even when it matches the last known one.
  if (!pendingStatus && status === remoteStatus) return;
  // Already queued and still being tried. One that gave up gets another try with this move.
  if (pendingStatus === status && link.link.nextAttemptAt) return;
  await tx
    .update(s.sentryIssue)
    .set({ pendingStatus: status, generation: sql`${s.sentryIssue.generation} + 1`, attempts: 0, error: null, nextAttemptAt: new Date(), updatedAt: new Date() })
    .where(and(eq(s.sentryIssue.integrationId, link.link.integrationId), eq(s.sentryIssue.sentryIssueId, link.link.sentryIssueId)));
}
