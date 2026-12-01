import { and, eq, isNotNull } from "drizzle-orm";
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
 * Changes that arrive from Sentry write the issue directly and never call this,
 * so a status never echoes back.
 */
export async function queueSentryStatus(tx: Tx, issueId: string, stateId: string) {
  const [link] = await tx
    .select({ link: s.sentryIssue })
    .from(s.sentryIssue)
    .innerJoin(s.sentryIntegration, eq(s.sentryIntegration.id, s.sentryIssue.integrationId))
    .where(and(eq(s.sentryIssue.issueId, issueId), isNotNull(s.sentryIntegration.encryptedToken)))
    .for("update", { of: s.sentryIssue });
  if (!link) return;
  const [state] = await tx.select({ trigger: s.issueState.trigger }).from(s.issueState).where(eq(s.issueState.id, stateId));
  if (!state) return;
  const status = sentryStatusFor(state.trigger);
  const pendingStatus = status === link.link.remoteStatus ? null : status;
  if (pendingStatus === link.link.pendingStatus) return;
  await tx
    .update(s.sentryIssue)
    .set({ pendingStatus, attempts: 0, error: null, nextAttemptAt: pendingStatus ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(s.sentryIssue.integrationId, link.link.integrationId), eq(s.sentryIssue.sentryIssueId, link.link.sentryIssueId)));
}
