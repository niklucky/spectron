import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { schema as s, type Database } from "@spectron/db";
import { exportActions, providerExportActions, type ExportConfig, type ExportProvider, type ExportStatus } from "@spectron/shared";
import { issueAccess, IssueInputError, IssueConflictError } from "../issues";
import type { JiraService } from "./jira";
import { TrackerSyncBusyError, trackerBusyRetryDelayMs, type TrackerService } from "./tracker";
import { removedLinkHash } from "./export-events";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Setting = typeof s.exportSetting.$inferSelect;
type Job = typeof s.exportJob.$inferSelect;
export const defaultExportConfig: ExportConfig = { mode: "off", intervalMinutes: 15, actions: [...exportActions] };
/** A job that waits for an earlier one; it retries with backoff instead of failing. */
class ExportWait extends Error {}
export function createExportService(db: Database, jira: JiraService, tracker: TrackerService) {
  async function access(actor: string, projectId: string, write = false) {
    await db.transaction(tx => issueAccess(tx, actor, projectId, write, true));
  }
  async function setting(projectId: string, provider: ExportProvider) {
    return (await db.select().from(s.exportSetting).where(and(eq(s.exportSetting.projectId, projectId), eq(s.exportSetting.provider, provider))))[0];
  }
  /**
   * The off switch as it is now: `stops` counts the times it was turned off, so
   * a later look can tell an off and on in between from nothing having happened.
   */
  async function switchState(projectId: string, provider: ExportProvider) {
    const table = provider === "jira" ? s.jiraIntegration : s.projectIntegration;
    return (await db.select({ enabled: table.enabled, stops: table.stops }).from(table).where(eq(table.projectId, projectId)))[0];
  }
  async function enabled(projectId: string, provider: ExportProvider) {
    return !!(await switchState(projectId, provider))?.enabled;
  }
  async function connected(projectId: string, provider: ExportProvider) {
    const table = provider === "jira" ? s.jiraIntegration : s.projectIntegration;
    if (!(await db.select({ id: table.id }).from(table).where(eq(table.projectId, projectId)))[0]) throw new IssueInputError("Connect the integration first.");
  }
  async function entityLinked(c: Setting, issueId: string, kind: "issue" | "comment" = "issue") {
    if (c.provider === "jira") {
      const rows = await db.select({ id: s.integrationRecord.externalId }).from(s.integrationRecord).innerJoin(s.jiraIntegration, eq(s.jiraIntegration.id, s.integrationRecord.integrationId)).where(and(eq(s.jiraIntegration.projectId, c.projectId), eq(s.integrationRecord.kind, kind), eq(s.integrationRecord.localId, issueId)));
      return !!rows[0]?.id;
    }
    const rows = await db.select({ id: s.integrationEntity.externalId }).from(s.integrationEntity).innerJoin(s.projectIntegration, eq(s.projectIntegration.id, s.integrationEntity.integrationId)).where(and(eq(s.projectIntegration.projectId, c.projectId), eq(s.integrationEntity.entityType, kind), eq(s.integrationEntity.localId, issueId)));
    return !!rows[0]?.id;
  }
  /**
   * Cancels jobs. A cancelled link export leaves the Jira link in place, so its
   * removal record goes too and imports show the Jira link again.
   */
  async function cancel(tx: Tx, c: Setting, jobs: Job[]) {
    if (!jobs.length) return;
    // A job that finished since it was read keeps its outcome.
    const cancelled = await tx.update(s.exportJob).set({ status: "cancelled", updatedAt: new Date() })
      .where(and(inArray(s.exportJob.id, jobs.map(job => job.id)), inArray(s.exportJob.status, ["pending", "failed", "running"])))
      .returning({ action: s.exportJob.action, entityId: s.exportJob.entityId });
    const links = cancelled.filter(job => job.action.startsWith("link.")).map(job => job.entityId);
    if (c.provider !== "jira" || !links.length) return;
    const [integration] = await tx.select({ id: s.jiraIntegration.id }).from(s.jiraIntegration).where(eq(s.jiraIntegration.projectId, c.projectId));
    if (!integration) return;
    await tx.delete(s.integrationRecord).where(and(
      eq(s.integrationRecord.integrationId, integration.id),
      eq(s.integrationRecord.kind, "link"),
      inArray(s.integrationRecord.localId, links),
      eq(s.integrationRecord.localHash, removedLinkHash),
    ));
  }
  /**
   * Cancels everything queued for an integration, a job a worker has claimed
   * included: one being sent may still arrive, but is never retried or
   * recovered. Runs in the transaction that flips the off switch.
   */
  async function clearQueue(tx: Tx, projectId: string, provider: ExportProvider) {
    const [c] = await tx.select().from(s.exportSetting).where(and(eq(s.exportSetting.projectId, projectId), eq(s.exportSetting.provider, provider)));
    if (!c) return;
    await cancel(tx, c, await tx.select().from(s.exportJob).where(and(eq(s.exportJob.settingId, c.id), inArray(s.exportJob.status, ["pending", "failed", "running"]))));
  }
  /**
   * Cancels a change whose save was under way when the integration was switched
   * off and got into the queue after that. The integration row is locked while
   * this looks, so it cannot be switched on half-way and lose jobs queued then.
   */
  async function cancelWhileOff(projectId: string, provider: ExportProvider) {
    const table = provider === "jira" ? s.jiraIntegration : s.projectIntegration;
    await db.transaction(async tx => {
      const [integration] = await tx.select({ enabled: table.enabled }).from(table).where(eq(table.projectId, projectId)).for("share");
      if (integration && !integration.enabled) await clearQueue(tx, projectId, provider);
    });
  }
  async function trackerRun(c: Setting, target: NonNullable<Parameters<TrackerService["run"]>[4]>, since?: number) {
    const result = await tracker.run(c.actorId, c.projectId, "push", false, { ...target, ...(since === undefined ? {} : { since }) });
    if (result.errors.length) throw new IssueConflictError(result.errors.join("; "));
  }
  // `since`: the worker's look at the off switch before it claimed the job. The
  // provider refuses the job if the integration has been off after that.
  async function dispatch(c: Setting, job: Job, reconcileId?: string, since?: number) {
    await access(c.actorId, c.projectId, true);
    // A link is sent only when both issues are already in Jira; it never exports an issue.
    if (job.action.startsWith("link.")) {
      if (c.provider !== "jira") return;
      if (job.action === "link.create" && c.config.actions.includes("issue.create")) {
        // An end that is still on its way to Jira: send the link after it.
        const [link] = await db.select().from(s.issueLink).where(and(eq(s.issueLink.id, job.entityId), eq(s.issueLink.projectId, c.projectId)));
        for (const end of link?.targetIssueId ? [link.issueId, link.targetIssueId] : []) {
          if (await entityLinked(c, end)) continue;
          const [earlier] = await db.select({ id: s.exportJob.id }).from(s.exportJob).where(and(
            eq(s.exportJob.settingId, c.id),
            eq(s.exportJob.issueId, end),
            inArray(s.exportJob.status, ["pending", "failed"]),
            sql`${s.exportJob.action} not like 'link.%'`,
          )).limit(1);
          if (earlier) throw new ExportWait("A linked issue is still being sent to Jira. The link follows it.");
        }
      }
      if (job.action === "link.create") await jira.pushLink(c.actorId, c.projectId, job.entityId, since);
      else await jira.deleteLink(c.actorId, c.projectId, job.entityId, since);
      return;
    }
    const [parent] = await db.select().from(s.issue).where(and(eq(s.issue.id, job.issueId), eq(s.issue.projectId, c.projectId)));
    if (!parent || parent.deletedAt) return;
    if (job.action.startsWith("comment.")) {
      const [comment] = await db.select().from(s.issueComment).where(and(eq(s.issueComment.id, job.entityId), eq(s.issueComment.issueId, job.issueId)));
      if (!comment || comment.deletedAt) return;
      if (job.action === "comment.update" && !c.config.actions.includes("comment.create") && !(await entityLinked(c, job.entityId, "comment"))) throw new IssueInputError("The comment is not linked. Enable comment creation or send it manually first.");
    }
    if (job.action.startsWith("worklog.")) {
      const [log] = await db.select().from(s.issueWorklog).where(and(eq(s.issueWorklog.id, job.entityId), eq(s.issueWorklog.issueId, job.issueId)));
      if (!log || (!reconcileId && (job.action === "worklog.create" ? !!log.deletedAt : !log.deletedAt))) return;
      // A worklog created and deleted before export needs no remote parent.
      if (!reconcileId && job.action === "worklog.delete" && !(await entityLinked(c, job.issueId))) return;
    }
    if (!(await entityLinked(c, job.issueId))) {
      // Linking a remote worklog sends nothing new: it never exports its issue.
      if (reconcileId) throw new IssueInputError("The worklog's issue is not linked, so there is no remote worklog to link.");
      if (!c.config.actions.includes("issue.create")) throw new IssueInputError("The issue is not linked. Enable issue creation or export the issue manually first.");
      if (c.provider === "jira") await jira.pushIssue(c.actorId, c.projectId, job.issueId, false, since);
      else await trackerRun(c, { issueId: job.issueId }, since);
    }
    if (job.action.startsWith("issue.")) {
      if (c.provider === "jira") await jira.pushIssue(c.actorId, c.projectId, job.issueId, false, since);
      else await trackerRun(c, { issueId: job.issueId }, since);
    } else if (job.action.startsWith("comment.")) {
      if (c.provider === "jira") await jira.pushComment(c.actorId, c.projectId, job.entityId, false, since);
      else await trackerRun(c, { issueId: job.issueId, commentId: job.entityId }, since);
    } else if (c.provider === "jira") {
      await jira.pushWorklog(c.actorId, c.projectId, job.entityId, job.action === "worklog.delete", reconcileId, since);
    } else {
      await trackerRun(c, { issueId: job.issueId, worklogId: job.entityId, remove: job.action === "worklog.delete", ...(reconcileId ? { reconcileId } : {}) }, since);
    }
  }
  let running = false;
  let stopped = false;
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const settings = await db.select().from(s.exportSetting);
      for (const candidate of settings) {
        if (stopped || candidate.config.mode === "off") continue;
        // Switched off: nothing is recovered or sent, and a change whose save
        // was under way when the switch was flipped is cancelled here, also
        // for a schedule whose next run is still ahead.
        if (!(await enabled(candidate.projectId, candidate.provider))) {
          await cancelWhileOff(candidate.projectId, candidate.provider);
          continue;
        }
        if (candidate.config.mode === "scheduled" && candidate.nextRunAt && candidate.nextRunAt > new Date()) continue;
        const guard = await db.$client.connect();
        const key = `export:${candidate.id}`;
        let held = false;
        let broken = false;
        const onError = () => { broken = true; };
        guard.on("error", onError);
        try {
          held = !!(await guard.query("select pg_try_advisory_lock(hashtext($1)) as locked", [key])).rows[0]?.locked;
          if (!held) continue;
          // Any running job left after its session lock disappeared was interrupted.
          await db.update(s.exportJob).set({ status: "pending" }).where(and(eq(s.exportJob.settingId, candidate.id), eq(s.exportJob.status, "running")));
          const jobs = await db.select().from(s.exportJob).where(and(eq(s.exportJob.settingId, candidate.id), eq(s.exportJob.status, "pending"), lte(s.exportJob.availableAt, new Date()))).orderBy(asc(s.exportJob.createdAt), asc(s.exportJob.id)).limit(100);
          let waitingForTracker = false;
          for (const job of jobs) {
            if (stopped || broken) break;
            const c = await setting(candidate.projectId, candidate.provider);
            if (!c || c.config.mode === "off" || (c.config.mode === "scheduled" && c.nextRunAt && c.nextRunAt > new Date())) break;
            if (!c.config.actions.includes(job.action)) {
              await db.transaction(tx => cancel(tx, c, [job]));
              continue;
            }
            // Looked at before the claim and handed to the provider with the
            // job: once the switch goes off, this job is cancelled and stays
            // unsent, also when the integration is on again a moment later.
            const now = await switchState(c.projectId, c.provider);
            if (!now?.enabled) break;
            const [claimed] = await db.update(s.exportJob).set({ status: "running", attempts: job.attempts + 1, error: null, updatedAt: new Date() }).where(and(eq(s.exportJob.id, job.id), eq(s.exportJob.status, "pending"))).returning();
            if (!claimed) continue;
            // The off switch cancels a claimed job too; its outcome then stays "cancelled".
            const claim = and(eq(s.exportJob.id, job.id), eq(s.exportJob.status, "running"));
            try {
              await dispatch(c, job, undefined, now.stops);
              await db.update(s.exportJob).set({ status: "succeeded", updatedAt: new Date() }).where(claim);
            } catch (error) {
              // Refused because the integration was switched off after the claim: cancelled, not failed.
              if (!(await enabled(c.projectId, c.provider))) {
                await db.transaction(tx => cancel(tx, c, [job]));
                break;
              }
              const message = error instanceof Error ? error.message : "Export failed.";
              if (error instanceof TrackerSyncBusyError) {
                // Contention prevented the request, so it does not count as an attempt.
                await db.update(s.exportJob).set({
                  status: "pending", attempts: job.attempts, error: message,
                  availableAt: new Date(Date.now() + trackerBusyRetryDelayMs), updatedAt: new Date(),
                }).where(claim);
                waitingForTracker = true;
                break;
              }
              const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
              const transient = error instanceof ExportWait || status === 429 || status >= 500 || (status === 0 && /busy|current Jira request/.test(message));
              const retry = transient && job.attempts < 4;
              await db.update(s.exportJob).set({ status: retry ? "pending" : "failed", error: message.slice(0, 2000), availableAt: new Date(Date.now() + Math.min(15 * 60_000, 10_000 * 2 ** job.attempts)), updatedAt: new Date() }).where(claim);
            }
          }
          if (!waitingForTracker && candidate.config.mode === "scheduled" && jobs.length < 100) {
            await db.update(s.exportSetting).set({ nextRunAt: new Date(Date.now() + candidate.config.intervalMinutes * 60_000) }).where(and(eq(s.exportSetting.id, candidate.id), eq(s.exportSetting.updatedAt, candidate.updatedAt)));
          }
        } finally {
          if (held && !broken) { try { await guard.query("select pg_advisory_unlock(hashtext($1))", [key]); } catch { broken = true; } }
          guard.off("error", onError);
          guard.release(broken);
        }
      }
    } finally { running = false; }
  }
  return {
    async get(actor: string, projectId: string, provider: ExportProvider): Promise<ExportStatus> {
      await access(actor, projectId);
      const c = await setting(projectId, provider);
      const counts: ExportStatus["counts"] = { pending: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
      if (!c) return { config: { ...defaultExportConfig, actions: [...providerExportActions(provider)] }, nextRunAt: null, counts, entries: [] };
      const grouped = await db.select({ status: s.exportJob.status, count: sql<number>`count(*)::int` }).from(s.exportJob).where(eq(s.exportJob.settingId, c.id)).groupBy(s.exportJob.status);
      for (const row of grouped) counts[row.status] = row.count;
      // A worklog create with a lost answer is linked from a log entry of that
      // worklog: its create, or the delete that followed it. Also from an entry
      // that was cancelled since (export or the integration turned off). Those
      // entries come first, so the 50 newest of the rest cannot hide them.
      const unlinked = sql`${s.exportJob.action} like 'worklog.%' and ${s.exportJob.status} in ('failed','cancelled') and exists (select 1 from ${s.exportWorklog} where ${s.exportWorklog.projectId} = ${projectId} and ${s.exportWorklog.provider} = ${provider} and ${s.exportWorklog.localId} = ${s.exportJob.entityId} and ${s.exportWorklog.pendingCreate})`;
      const entries = await db.select().from(s.exportJob).where(eq(s.exportJob.settingId, c.id)).orderBy(sql`case when ${unlinked} then 0 when ${s.exportJob.status} = 'failed' then 1 when ${s.exportJob.status} in ('pending','running') then 2 else 3 end`, desc(s.exportJob.createdAt)).limit(50);
      const stopped = entries.filter(row => row.action.startsWith("worklog.") && ["failed", "cancelled"].includes(row.status));
      const uncertain = new Set(stopped.length ? (await db.select({ id: s.exportWorklog.localId }).from(s.exportWorklog).where(and(
        eq(s.exportWorklog.projectId, projectId), eq(s.exportWorklog.provider, provider), eq(s.exportWorklog.pendingCreate, true),
        inArray(s.exportWorklog.localId, stopped.map(row => row.entityId)),
      ))).map(row => row.id) : []);
      return { config: c.config, nextRunAt: c.nextRunAt?.toISOString() ?? null, counts, entries: entries.map(row => ({ ...row, createdAt: row.createdAt.toISOString(), ...(stopped.includes(row) && uncertain.has(row.entityId) ? { reconcile: true } : {}) })) };
    },
    async save(actor: string, projectId: string, provider: ExportProvider, config: ExportConfig) {
      await access(actor, projectId, true);
      await connected(projectId, provider);
      if (!["off", "on_save", "scheduled"].includes(config.mode) || ![15,60,1440].includes(config.intervalMinutes) || config.actions.some(a => !exportActions.includes(a)) || new Set(config.actions).size !== config.actions.length) throw new IssueInputError("Invalid export settings.");
      config = { ...config, actions: config.actions.filter(a => providerExportActions(provider).includes(a)) };
      await db.transaction(async tx => {
        await issueAccess(tx, actor, projectId, true, true);
        const values = { actorId: actor, config, nextRunAt: config.mode === "scheduled" ? new Date(Date.now() + config.intervalMinutes * 60_000) : null, updatedAt: new Date() };
        const [c] = await tx.insert(s.exportSetting).values({ projectId, provider, ...values }).onConflictDoUpdate({ target: [s.exportSetting.projectId, s.exportSetting.provider], set: values }).returning();
        const jobs = await tx.select().from(s.exportJob).where(and(eq(s.exportJob.settingId, c!.id), inArray(s.exportJob.status, ["pending", "failed"])));
        await cancel(tx, c!, jobs.filter(job => config.mode === "off" || !config.actions.includes(job.action)));
      });
    },
    /**
     * The integration's off switch. Turning it off cancels what is queued, as
     * turning export off does, and turning it on starts from an empty queue: a
     * change that slipped in while it was off is not sent now. Both happen in
     * the transaction that flips the switch. The export settings are kept.
     */
    async setEnabled(actor: string, projectId: string, provider: ExportProvider, enabled: boolean) {
      await access(actor, projectId, true);
      const clear = (tx: Tx) => clearQueue(tx, projectId, provider);
      return provider === "jira" ? jira.setEnabled(actor, projectId, enabled, clear) : tracker.setEnabled(actor, projectId, enabled, clear);
    },
    async retry(actor: string, projectId: string, provider: ExportProvider, id: string) {
      await access(actor, projectId, true);
      const c = await setting(projectId, provider);
      if (!c || c.config.mode === "off") throw new IssueInputError("Enable export before retrying.");
      if (!(await enabled(projectId, provider))) throw new IssueInputError("Turn the integration on before retrying.");
      const [job] = await db.select().from(s.exportJob).where(and(eq(s.exportJob.id, id), eq(s.exportJob.settingId, c.id)));
      if (!job || job.status !== "failed" || !c.config.actions.includes(job.action)) throw new IssueInputError("This export cannot be retried with the current settings.");
      await db.update(s.exportJob).set({ status: "pending", attempts: 0, availableAt: new Date(), updatedAt: new Date() }).where(and(eq(s.exportJob.id, id), eq(s.exportJob.status, "failed")));
    },
    async reconcile(actor: string, projectId: string, provider: ExportProvider, id: string, remoteId: string) {
      await access(actor, projectId, true);
      const c = await setting(projectId, provider);
      if (!c) throw new IssueInputError("Export settings not found.");
      const [job] = await db.select().from(s.exportJob).where(and(eq(s.exportJob.id, id), eq(s.exportJob.settingId, c.id)));
      // Cancelled entries too: the off switch and export Off cancel a failed
      // job, and its worklog may still wait to be linked.
      if (!job || !["failed", "cancelled"].includes(job.status) || !job.action.startsWith("worklog.")) throw new IssueInputError("Choose a failed worklog export.");
      // A cancelled entry may never have been sent. Only a create that was
      // sent and not confirmed has a remote worklog to link.
      const [unconfirmed] = await db.select({ id: s.exportWorklog.id }).from(s.exportWorklog).where(and(eq(s.exportWorklog.projectId, projectId), eq(s.exportWorklog.provider, provider), eq(s.exportWorklog.localId, job.entityId), eq(s.exportWorklog.pendingCreate, true)));
      if (!unconfirmed) throw new IssueInputError("No uncertain worklog create to reconcile.");
      await dispatch({ ...c, actorId: actor }, job, remoteId);
    },
    tick,
    start() {
      const timer = setInterval(() => { void tick().catch(() => console.error("Export worker tick failed.")); }, 2000);
      timer.unref();
      return async () => { stopped = true; clearInterval(timer); while (running) await new Promise(resolve => setTimeout(resolve, 50)); };
    },
  };
}
export type ExportService = ReturnType<typeof createExportService>;
