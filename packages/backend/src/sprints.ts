import { and, eq, inArray, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import {
  ISSUE_SPRINTS_MAX,
  SPRINT_GOAL_MAX_LENGTH,
  SPRINT_NAME_MAX_LENGTH,
  compareSprints,
  sprintBurndown,
  sprintOutcome,
  validateSprintDates,
  type IssueTrigger,
  type JiraSprint,
  type Sprint,
  type SprintBurndown,
  type SprintEstimate,
  type SprintInput,
  type SprintOutcome,
  type SprintProgress,
  type SprintResult,
  type SprintState,
} from "@spectron/shared";
import { historyChanges } from "./history-changes";
import { issueAccess, IssueInputError } from "./issues";
import { ProjectAccessError } from "./projects";
import { domainWebhookActor, type WebhookActorType, type WebhookEmitter } from "./webhooks/emitter";

const { sprint, issueSprint, issue, issueHistory, issueState, projectHistory } = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Row = typeof sprint.$inferSelect;

export const presentSprint = (row: Row): Sprint => ({
  id: row.id,
  projectId: row.projectId,
  name: row.name,
  goal: row.goal,
  state: row.state,
  startAt: row.startAt?.toISOString() ?? null,
  endAt: row.endAt?.toISOString() ?? null,
  completedAt: row.completedAt?.toISOString() ?? null,
  externalId: row.externalId,
  deletedAt: row.deletedAt?.toISOString() ?? null,
});

/** Every sprint of the project in listing order; deleted ones stay so history can name them. */
export async function projectSprints(tx: Tx | Database, projectId: string): Promise<Sprint[]> {
  const rows = await tx.select().from(sprint).where(eq(sprint.projectId, projectId));
  return rows.map(presentSprint).sort(compareSprints);
}

export async function issueSprintIds(tx: Tx | Database, issueId: string): Promise<string[]> {
  return (await tx.select({ id: issueSprint.sprintId }).from(issueSprint).where(eq(issueSprint.issueId, issueId)))
    .map((row) => row.id)
    .sort();
}

/** Each issue's sprints in the project, for listings. */
export async function projectIssueSprints(tx: Tx | Database, projectId: string): Promise<Map<string, string[]>> {
  const rows = await tx.select({ issueId: issueSprint.issueId, sprintId: issueSprint.sprintId })
    .from(issueSprint).where(eq(issueSprint.projectId, projectId));
  const byIssue = new Map<string, string[]>();
  for (const row of rows) byIssue.set(row.issueId, [...(byIssue.get(row.issueId) ?? []), row.sprintId]);
  for (const ids of byIssue.values()) ids.sort();
  return byIssue;
}

/** Sprints an issue can be put in: any sprint of the project that isn't deleted, closed ones included. */
export async function validateSprintIds(tx: Tx, projectId: string, ids: string[]) {
  if (ids.length > ISSUE_SPRINTS_MAX || new Set(ids).size !== ids.length)
    throw new IssueInputError(`Choose up to ${ISSUE_SPRINTS_MAX} distinct sprints.`);
  if (!ids.length) return;
  const found = await tx.select({ id: sprint.id }).from(sprint)
    .where(and(eq(sprint.projectId, projectId), inArray(sprint.id, ids), isNull(sprint.deletedAt)));
  if (found.length !== ids.length) throw new IssueInputError("Choose sprints from this project.");
}

/**
 * Makes `ids` the issue's sprints. Rows that stay are not rewritten, so the
 * time an issue joined a sprint is kept; `addedAt` is null for joins whose
 * time is unknown (an import).
 */
export async function setIssueSprints(tx: Tx, projectId: string, issueId: string, ids: string[], addedAt: Date | null = new Date()) {
  const current = await issueSprintIds(tx, issueId);
  const removed = current.filter((id) => !ids.includes(id));
  const added = [...new Set(ids)].filter((id) => !current.includes(id));
  if (removed.length)
    await tx.delete(issueSprint).where(and(eq(issueSprint.issueId, issueId), inArray(issueSprint.sprintId, removed)));
  if (added.length)
    await tx.insert(issueSprint).values(added.map((sprintId) => ({ projectId, issueId, sprintId, addedAt })));
}

const sprintStateRank: Record<SprintState, number> = { planned: 0, active: 1, closed: 2 };

/**
 * Records a change of an issue's sprints that was not a save of the issue: a
 * carry-over, a deleted sprint, an import. The issue gets a history entry and
 * a new `updatedAt`, so a save based on its sprints as they were is refused
 * as a conflict instead of undoing the change. Returns the issue as it is now.
 */
export async function recordIssueSprints(
  tx: Tx, actorUserId: string, row: typeof issue.$inferSelect, before: string[], after: string[],
): Promise<typeof issue.$inferSelect> {
  const [updated] = await tx.update(issue)
    .set({ updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)) })
    .where(eq(issue.id, row.id)).returning();
  await tx.insert(issueHistory).values({
    issueId: row.id, actorUserId, action: "updated", createdAt: updated!.updatedAt,
    changes: { sprintIds: { before: [...before].sort(), after: [...after].sort() } },
  });
  return updated!;
}

/**
 * Brings an imported issue's Jira sprints in line with Jira: creates or
 * updates each sprint by its Jira id, then replaces the issue's membership of
 * Jira sprints. Sprints made in Spectron are left alone, and so is a Jira
 * sprint that was deleted here. A sprint never moves backwards: one started
 * or closed here stays so while Jira still lists it as earlier, since sprints
 * are not sent to Jira. Returns the issue's sprints before and after.
 */
export async function importJiraSprints(tx: Tx, projectId: string, issueId: string, remote: JiraSprint[]) {
  const before = await issueSprintIds(tx, issueId);
  const known = remote.length
    ? await tx.select().from(sprint)
        .where(and(eq(sprint.projectId, projectId), inArray(sprint.externalId, remote.map((item) => item.id))))
    : [];
  const wanted: string[] = [];
  // Before anything this import writes, which the database dates from the start of the transaction.
  const [clock] = (await tx.execute<{ ms: string }>(sql`SELECT extract(epoch FROM now()) * 1000 AS ms`)).rows;
  const now = new Date(Math.floor(Number(clock!.ms)) - 1);
  for (const item of remote) {
    const values = {
      name: item.name,
      goal: item.goal,
      state: item.state,
      startAt: item.startAt ? new Date(item.startAt) : null,
      endAt: item.endAt ? new Date(item.endAt) : null,
      completedAt: item.completedAt ? new Date(item.completedAt) : null,
    };
    const existing = known.find((row) => row.externalId === item.id);
    // What was done in a sprint is counted as of its close, so the first one known stays. Jira can leave it out.
    if (values.state === "closed") {
      const first = existing?.state === "closed" ? existing.completedAt ?? existing.endAt ?? existing.updatedAt : null;
      values.completedAt = first ?? values.completedAt ?? (values.endAt && values.endAt < now ? values.endAt : now);
    }
    if (existing?.deletedAt) continue;
    if (existing && sprintStateRank[existing.state] > sprintStateRank[values.state]) {
      values.state = existing.state;
      values.startAt ??= existing.startAt;
      values.completedAt = existing.completedAt;
    }
    if (!existing) {
      const [created] = await tx.insert(sprint).values({ projectId, externalId: item.id, ...values }).returning({ id: sprint.id });
      wanted.push(created!.id);
      continue;
    }
    const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
    if (existing.name !== values.name || existing.goal !== values.goal || existing.state !== values.state ||
      !same(existing.startAt, values.startAt) || !same(existing.endAt, values.endAt) || !same(existing.completedAt, values.completedAt))
      await tx.update(sprint).set(values).where(eq(sprint.id, existing.id));
    wanted.push(existing.id);
  }
  const fromJira = before.length
    ? (await tx.select({ id: sprint.id }).from(sprint)
        .where(and(inArray(sprint.id, before), isNotNull(sprint.externalId)))).map((row) => row.id)
    : [];
  const after = [...new Set([...before.filter((id) => !fromJira.includes(id)), ...wanted])].sort();
  if (after.join() !== before.join()) await setIssueSprints(tx, projectId, issueId, after, null);
  return { before, after, changed: after.join() !== before.join() };
}

/**
 * The sprint's issues as the sprint counts them. In an open sprint that is how
 * they stand now. A closed sprint keeps how they stood when it was closed: an
 * issue carried over and finished later was not done in it, and one reopened
 * later was. That is saved with the close (`keepSprintResults`). For a sprint
 * closed before it was, or closed in Jira, the issue's history tells its status
 * and estimate at that moment.
 * Only in a sprint from Jira does a completion time go before it: work finished
 * in Jira just before the sprint was closed can arrive here just after.
 *
 * An issue imported after the sprint was closed has no history from then. It
 * counts as it was imported: its completion time decides, and without one, the
 * sprints it went on to, as work that is also in a later sprint was not
 * finished in this one. Deleted issues don't count.
 *
 * `times` adds when each issue was finished, which only the burndown needs.
 */
async function sprintMembers(tx: Tx | Database, projectId: string, where?: SQL, times = false) {
  const closed = sql`${sprint.state} = 'closed'`;
  const unsaved = sql`(${closed} AND ${issueSprint.result} IS NULL)`;
  const closedAt = sql`(CASE WHEN ${closed} THEN coalesce(${sprint.completedAt}, ${sprint.endAt}, ${sprint.updatedAt}) END)`;
  const history = sql`${issueHistory} h WHERE h.issue_id = ${issue.id} AND h.entity_type = 'issue'`;
  const updates = sql`${history} AND h.action = 'updated'`;
  // An import can date an issue's creation to where it came from, before it was here; only one made here records its number.
  const madeHere = sql`${history} AND h.action = 'created' AND h.changes ? 'number'`;
  // The last of each issue's sprints to be closed; one that is still open is later than any of them.
  const last = tx.select({
    issueId: issueSprint.issueId,
    at: sql`max(CASE WHEN ${closed} THEN coalesce(${sprint.completedAt}, ${sprint.endAt}, ${sprint.updatedAt}) ELSE 'infinity' END)`.as("last_sprint_at"),
  }).from(issueSprint).innerJoin(sprint, eq(sprint.id, issueSprint.sprintId))
    .where(and(eq(issueSprint.projectId, projectId), isNull(sprint.deletedAt)))
    .groupBy(issueSprint.issueId).as("last_sprints");
  const rows = await tx.select({
    issueId: issueSprint.issueId,
    sprintId: issueSprint.sprintId,
    addedAt: issueSprint.addedAt,
    resolvedAt: issue.resolvedAt,
    updatedAt: issue.updatedAt,
    estimate: issue.estimateTime,
    trigger: issueState.trigger,
    closedAt: closedAt.mapWith(sprint.completedAt) as SQL<Date | null>,
    fromJira: sql<boolean>`${sprint.externalId} IS NOT NULL`,
    saved: { outcome: issueSprint.result, estimate: issueSprint.resultEstimate, at: issueSprint.resultAt },
    recorded: sql<boolean>`CASE WHEN ${unsaved} THEN
      coalesce((SELECT min(h.created_at) FROM ${history} AND h.action = 'created'), ${issue.createdAt}) <= ${closedAt}
      AND (coalesce(${issueSprint.addedAt} <= ${closedAt}, true) OR EXISTS (SELECT 1 FROM ${madeHere})) END`,
    // The first change after the sprint was closed names what was there until then.
    changed: sql<{ trigger: IssueTrigger; at: number } | null>`CASE WHEN ${unsaved} THEN (
      SELECT jsonb_build_object('trigger', st.trigger, 'at', extract(epoch FROM h.created_at) * 1000)
      FROM ${issueHistory} h JOIN ${issueState} st ON st.id = h.changes->'stateId'->>'before'
      WHERE h.issue_id = ${issue.id} AND h.entity_type = 'issue' AND h.action = 'updated' AND h.changes ? 'stateId' AND h.created_at > ${closedAt}
      ORDER BY h.created_at, h.id LIMIT 1) END`,
    estimateThen: sql<{ value: number | null } | null>`CASE WHEN ${unsaved} THEN (SELECT jsonb_build_object('value', h.changes->'estimateTime'->'before')
      FROM ${updates} AND h.changes ? 'estimateTime' AND h.created_at > ${closedAt} ORDER BY h.created_at, h.id LIMIT 1) END`,
    // When the issue got the status it had then: changed to it, or was made in it here.
    changedAt: (times ? sql`CASE WHEN ${issueSprint.result} IS NULL THEN greatest(
      (SELECT max(h.created_at) FROM ${updates} AND h.changes ? 'stateId' AND h.created_at <= coalesce(${closedAt}, 'infinity')),
      (SELECT max(h.created_at) FROM ${madeHere} AND h.created_at <= coalesce(${closedAt}, 'infinity'))) END` : sql`NULL::timestamptz`)
      .mapWith(issueHistory.createdAt) as SQL<Date | null>,
    wentOn: sql<boolean>`${last.at} > ${closedAt}`,
  }).from(issueSprint)
    .innerJoin(sprint, eq(sprint.id, issueSprint.sprintId))
    .innerJoin(issue, eq(issue.id, issueSprint.issueId))
    .innerJoin(issueState, eq(issueState.id, issue.stateId))
    .innerJoin(last, eq(last.issueId, issue.id))
    .where(and(eq(issueSprint.projectId, projectId), where, isNull(sprint.deletedAt), isNull(issue.deletedAt)));
  return rows.map((row) => {
    const { closedAt } = row;
    const member = { issueId: row.issueId, sprintId: row.sprintId, addedAt: row.addedAt, updatedAt: row.updatedAt, closedAt };
    if (closedAt && row.saved.outcome)
      return { ...member, outcome: row.saved.outcome, estimate: row.saved.estimate, finishedAt: row.saved.at, changedAt: null };
    const resolved = row.trigger === "finished" ? row.resolvedAt : null;
    const inTime = !!resolved && (!closedAt || resolved <= closedAt);
    // As it was then; for an issue imported later, as it was imported.
    const then = sprintOutcome(row.changed?.trigger ?? row.trigger);
    // A completion time from after a change made here is of that change, not of the import.
    const importedLate = !!resolved && !inTime && (!row.changed || resolved.getTime() < row.changed.at);
    const outcome: SprintOutcome =
      !closedAt ? then
      : row.recorded ? (inTime && row.fromJira ? "done" : then)
      : inTime ? "done"
      : importedLate || row.wentOn ? "open"
      : then;
    return {
      ...member, outcome, estimate: row.estimateThen ? row.estimateThen.value : row.estimate,
      // When it was finished or cancelled, if that was recorded.
      finishedAt: inTime ? resolved : closedAt ? row.changedAt : null,
      changedAt: row.changedAt,
    };
  });
}

/**
 * Saves how issues stand in closed sprints, where it isn't saved yet: all of
 * a sprint's as it is closed (just before, so nothing depends on comparing
 * times), or one issue's before its status or estimate changes and after it is
 * imported.
 */
export async function keepSprintResults(tx: Tx, projectId: string, of: { closing: string } | { issueId: string }) {
  const where = "closing" in of ? eq(issueSprint.sprintId, of.closing)
    : and(eq(issueSprint.issueId, of.issueId), eq(sprint.state, "closed"), isNull(issueSprint.result));
  const rows = (await sprintMembers(tx, projectId, where, true)).map((row) => ({
    issue_id: row.issueId, sprint_id: row.sprintId, result: row.outcome, estimate: row.estimate,
    at: row.outcome === "open" ? null : row.finishedAt ?? row.changedAt,
  }));
  if (!rows.length) return;
  await tx.execute(sql`UPDATE ${issueSprint} AS x SET result = r.result, result_estimate = r.estimate, result_at = r.at
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(issue_id text, sprint_id text, result text, estimate integer, at timestamptz)
    WHERE x.issue_id = r.issue_id AND x.sprint_id = r.sprint_id`);
}

export type SprintTotals = { issues: SprintProgress; estimate: SprintEstimate };
const noTotals = (): SprintTotals => ({ issues: { total: 0, done: 0, open: 0, cancelled: 0 }, estimate: { total: 0, done: 0, open: 0 } });
function addToTotals({ issues, estimate }: SprintTotals, result: SprintResult) {
  issues.total++;
  issues[result.outcome]++;
  if (result.outcome === "cancelled" || !result.estimate) return;
  estimate.total += result.estimate;
  estimate[result.outcome] += result.estimate;
}

/** The sprint's issues and estimates: how much of them is done, open or cancelled. */
export async function sprintTotals(tx: Tx | Database, projectId: string, sprintId: string): Promise<SprintTotals> {
  const totals = noTotals();
  for (const row of await sprintMembers(tx, projectId, eq(issueSprint.sprintId, sprintId))) addToTotals(totals, row);
  return totals;
}

/** The same for every sprint of a project that has issues. */
export async function projectSprintTotals(tx: Tx | Database, projectId: string): Promise<Map<string, SprintTotals>> {
  const bySprint = new Map<string, SprintTotals>();
  for (const row of await sprintMembers(tx, projectId)) {
    const totals = bySprint.get(row.sprintId) ?? noTotals();
    addToTotals(totals, row);
    bySprint.set(row.sprintId, totals);
  }
  return bySprint;
}

/** How each issue of the project stood in its closed sprints, for listings. */
export async function projectSprintResults(tx: Tx | Database, projectId: string): Promise<Map<string, Record<string, SprintResult>>> {
  const byIssue = new Map<string, Record<string, SprintResult>>();
  for (const { issueId, sprintId, outcome, estimate } of await sprintMembers(tx, projectId, eq(sprint.state, "closed")))
    byIssue.set(issueId, { ...byIssue.get(issueId), [sprintId]: { outcome, estimate } });
  return byIssue;
}

export function createSprintService(db: Database, webhooks?: WebhookEmitter) {
  async function find(tx: Tx, projectId: string, id: string) {
    const [row] = await tx.select().from(sprint).where(and(eq(sprint.id, id), eq(sprint.projectId, projectId)));
    if (!row || row.deletedAt) throw new ProjectAccessError("Sprint not found.");
    return row;
  }
  async function record(tx: Tx, userId: string, before: Partial<Row>, after: Row, extra: Record<string, unknown> = {}) {
    const snapshot = (row: Partial<Row>) => ({
      name: row.name, goal: row.goal, state: row.state,
      startAt: row.startAt?.toISOString() ?? null, endAt: row.endAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null, deletedAt: row.deletedAt?.toISOString() ?? null,
    });
    const changes = { ...historyChanges(before.id ? snapshot(before) : {}, snapshot(after)), ...historyChanges({}, extra) };
    if (!Object.keys(changes).length) return;
    await tx.insert(projectHistory).values({
      projectId: after.projectId, actorUserId: userId, entityType: "sprint", entityId: after.id, changes,
    });
  }
  return {
    /** Creates a planned sprint, or edits one in any state. Dates left out stay as they are. */
    async save(userId: string, input: SprintInput): Promise<Sprint> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true);
        const name = input.name.trim();
        if (!name || name.length > SPRINT_NAME_MAX_LENGTH)
          throw new IssueInputError(`Enter a sprint name of up to ${SPRINT_NAME_MAX_LENGTH} characters.`);
        const goal = input.goal?.trim();
        if (goal !== undefined && goal.length > SPRINT_GOAL_MAX_LENGTH)
          throw new IssueInputError(`A sprint goal can have up to ${SPRINT_GOAL_MAX_LENGTH.toLocaleString("en-US")} characters.`);
        const before = input.id ? await find(tx, input.projectId, input.id) : undefined;
        const startAt = input.startAt === undefined ? before?.startAt?.toISOString() ?? null : input.startAt;
        const endAt = input.endAt === undefined ? before?.endAt?.toISOString() ?? null : input.endAt;
        try {
          validateSprintDates(startAt, endAt);
        } catch (cause) {
          throw new IssueInputError((cause as Error).message);
        }
        const values = {
          name,
          ...(goal !== undefined ? { goal } : {}),
          startAt: startAt ? new Date(startAt) : null,
          endAt: endAt ? new Date(endAt) : null,
          // The end stands in for a close that was never dated: changing it must not move the close.
          ...(before?.state === "closed" && !before.completedAt ? { completedAt: before.endAt ?? before.updatedAt } : {}),
        };
        const [row] = before
          ? await tx.update(sprint).set(values).where(eq(sprint.id, before.id)).returning()
          : await tx.insert(sprint).values({ ...values, projectId: input.projectId }).returning();
        await record(tx, userId, before ?? {}, row!);
        return presentSprint(row!);
      });
    },

    /** Starts a planned sprint. A project runs one sprint at a time. */
    async start(userId: string, input: { projectId: string; id: string }, actorType: WebhookActorType = "user"): Promise<Sprint> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true);
        const before = await find(tx, input.projectId, input.id);
        if (before.state === "active") return presentSprint(before);
        if (before.state === "closed") throw new IssueInputError("This sprint is closed. Create a new sprint instead.");
        const [running] = await tx.select({ name: sprint.name }).from(sprint).where(and(
          eq(sprint.projectId, input.projectId), eq(sprint.state, "active"), isNull(sprint.deletedAt), ne(sprint.id, before.id),
        ));
        if (running) throw new IssueInputError(`Close “${running.name}” before starting another sprint.`);
        const now = new Date();
        const [row] = await tx.update(sprint)
          // A start planned for later moves to now; one that has passed is kept.
          .set({ state: "active", startAt: before.startAt && before.startAt <= now ? before.startAt : now })
          .where(eq(sprint.id, before.id)).returning();
        if (row!.endAt && row!.endAt < row!.startAt!)
          throw new IssueInputError("This sprint's end date has passed. Change its dates, then start it.");
        await record(tx, userId, before, row!);
        await webhooks?.sprintChanged(tx, domainWebhookActor(userId, actorType), "sprint.started", row!, (await sprintTotals(tx, input.projectId, row!.id)).issues);
        return presentSprint(row!);
      });
    },

    /**
     * Closes the active sprint. Its issues stay in it for the record. With
     * `moveOpenTo`, the issues that are not finished or cancelled are also added
     * to that sprint, which is how they read as carried over. Each carried issue
     * records that its sprints changed, as any other change of them would.
     */
    async close(
      userId: string,
      input: { projectId: string; id: string; moveOpenTo?: string | null | undefined },
      actorType: WebhookActorType = "user",
    ): Promise<{ sprint: Sprint; moved: number }> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true);
        const before = await find(tx, input.projectId, input.id);
        if (before.state === "closed") return { sprint: presentSprint(before), moved: 0 };
        if (before.state !== "active") throw new IssueInputError("Start the sprint before closing it.");
        const actor = domainWebhookActor(userId, actorType);
        let moved = 0;
        let target: Row | undefined;
        let carried: (typeof issue.$inferSelect)[] = [];
        if (input.moveOpenTo) {
          target = input.moveOpenTo === before.id ? undefined : await find(tx, input.projectId, input.moveOpenTo).catch(() => undefined);
          if (!target || target.state !== "planned") throw new IssueInputError("Move unfinished issues to a planned sprint.");
          const open = await tx.select({ id: issue.id, issue }).from(issueSprint)
            .innerJoin(issue, eq(issue.id, issueSprint.issueId))
            .innerJoin(issueState, eq(issueState.id, issue.stateId))
            .where(and(
              eq(issueSprint.sprintId, before.id), isNull(issue.deletedAt),
              inArray(issueState.trigger, ["opened", "in_progress", "blocked"]),
            ));
          if (open.length) {
            const targetId = target.id;
            const added = await tx.insert(issueSprint)
              .values(open.map((row) => ({ projectId: input.projectId, issueId: row.id, sprintId: targetId })))
              .onConflictDoNothing().returning({ issueId: issueSprint.issueId });
            moved = added.length;
            carried = added.map(({ issueId }) => open.find((row) => row.id === issueId)!.issue);
          }
        }
        await keepSprintResults(tx, input.projectId, { closing: before.id });
        const [row] = await tx.update(sprint).set({ state: "closed", completedAt: new Date() })
          .where(eq(sprint.id, before.id)).returning();
        // Told once the sprint is closed, so each carried issue names its sprints as they now are.
        for (const item of carried) {
          const after = await issueSprintIds(tx, item.id);
          const previous = after.filter((id) => id !== target!.id);
          const changed = await recordIssueSprints(tx, userId, item, previous, after);
          await webhooks?.issueSprintsChanged(tx, actor, changed, previous, after);
        }
        await record(tx, userId, before, row!, moved ? { carriedOver: moved, carriedOverTo: input.moveOpenTo } : {});
        await webhooks?.sprintChanged(tx, actor, "sprint.closed", row!, (await sprintTotals(tx, input.projectId, row!.id)).issues, moved && target ? { count: moved, to: target } : undefined);
        return { sprint: presentSprint(row!), moved };
      });
    },

    /** Deletes a sprint and takes its issues out of it. Each issue records that its sprints changed; nothing else of it is touched. */
    async remove(userId: string, input: { projectId: string; id: string }, actorType: WebhookActorType = "user") {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true);
        const before = await find(tx, input.projectId, input.id);
        const members = await tx.select({ issue }).from(issueSprint).innerJoin(issue, eq(issue.id, issueSprint.issueId))
          .where(and(eq(issueSprint.sprintId, before.id), isNull(issue.deletedAt)));
        await tx.delete(issueSprint).where(eq(issueSprint.sprintId, before.id));
        // Told after the issues left the sprint and before it is marked deleted: the event names what is
        // left on each issue, and can still name the sprint that went.
        for (const member of members) {
          const ids = await issueSprintIds(tx, member.issue.id);
          const changed = await recordIssueSprints(tx, userId, member.issue, [...ids, before.id], ids);
          await webhooks?.issueSprintsChanged(tx, domainWebhookActor(userId, actorType), changed, [...ids, before.id], ids);
        }
        const [row] = await tx.update(sprint).set({ deletedAt: new Date() }).where(eq(sprint.id, before.id)).returning();
        await record(tx, userId, before, row!);
      });
    },

    /** Issues and estimates, done and not, of every sprint in the project that has issues. */
    async totals(userId: string, projectId: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        return projectSprintTotals(tx, projectId);
      });
    },

    /** One sprint with how much of it is done. */
    async get(userId: string, input: { projectId: string; id: string }): Promise<Sprint & SprintTotals> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId);
        const row = await find(tx, input.projectId, input.id);
        return { ...presentSprint(row), ...(await sprintTotals(tx, input.projectId, row.id)) };
      });
    },

    /**
     * Open issues per day over the sprint; null before it starts. A closed one
     * ends with what was not done when it was closed. Issues taken
     * out of the sprint leave no trace, and a completion time that was never
     * recorded (older imports, cancelled issues) is taken from the last update.
     * Days are UTC unless `utcOffsetMinutes` gives the reader's time zone.
     */
    async burndown(userId: string, input: { projectId: string; id: string; utcOffsetMinutes?: number | undefined }, now = new Date()): Promise<SprintBurndown | null> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId);
        const row = await find(tx, input.projectId, input.id);
        const rows = await sprintMembers(tx, row.projectId, eq(issueSprint.sprintId, row.id), true);
        // Nothing of a closed sprint is later than its close, also where a time is only a stand-in.
        const within = (value: Date, closedAt: Date | null) => (closedAt && value > closedAt ? closedAt : value).toISOString();
        const shown = presentSprint(row);
        // The close that its issues are counted as of, for one that was never dated.
        if (row.state === "closed") shown.completedAt ??= (row.endAt ?? row.updatedAt).toISOString();
        const result = sprintBurndown(shown, rows.map((item) => ({
          addedAt: item.addedAt && within(item.addedAt, item.closedAt),
          closedAt: item.outcome === "open" ? null : within(item.finishedAt ?? item.updatedAt, item.closedAt),
        })), now, input.utcOffsetMinutes ?? 0);
        return result && { ...result, approximate: rows.some((item) => item.outcome !== "open" && !item.finishedAt) };
      });
    },
  };
}
export type SprintService = ReturnType<typeof createSprintService>;
