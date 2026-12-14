/**
 * Read models and name resolution for the public API (/api/v1).
 *
 * Writes still go through the issue, comment and file services so history,
 * validation and Jira/Tracker export behave exactly as for edits in the app.
 * This module only translates the agent-friendly vocabulary (issue keys,
 * status names, emails, "me") into application ids and back.
 */
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { schema, type Database } from "@spectron/db";
import {
  applicationIdPattern,
  issueTimestamp,
  issueWebURL,
  type IssueFields,
  type IssueTrigger,
  type Sprint,
  compareSprints,
} from "@spectron/shared";
import { IssueInputError, optionOrder } from "./issues";
import { presentSprint as sprintFromRow, projectSprints } from "./sprints";
import { ProjectAccessError } from "./projects";

const {
  project,
  projectMember,
  issue,
  issueState,
  issuePriority,
  issueType,
  tag,
  issueTag,
  user,
  externalIdentity,
  projectField,
  issueLink,
  sprint,
  issueSprint,
} = schema;

export const issueSortFields = ["created", "updated", "due", "start", "key", "rank"] as const;
export type IssueSortField = (typeof issueSortFields)[number];
export type IssueSearch = {
  projects?: string[] | undefined;
  statuses?: string[] | undefined;
  categories?: IssueTrigger[] | undefined;
  assignee?: string | undefined;
  q?: string | undefined;
  /** `active`, `none` (in no planned or active sprint), or a sprint's id or name. */
  sprint?: string | undefined;
  externalKey?: string | undefined;
  createdAfter?: Date | undefined;
  createdBefore?: Date | undefined;
  updatedAfter?: Date | undefined;
  updatedBefore?: Date | undefined;
  resolvedAfter?: Date | undefined;
  resolvedBefore?: Date | undefined;
  dueAfter?: Date | undefined;
  dueBefore?: Date | undefined;
  startAfter?: Date | undefined;
  startBefore?: Date | undefined;
  includeDeleted?: boolean | undefined;
  sort: IssueSortField;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};
/** Agent-facing issue fields: names instead of ids wherever a person would use one. */
export type PublicIssueInput = {
  title?: string | undefined;
  description?: string | undefined;
  status?: string | undefined;
  priority?: string | null | undefined;
  type?: string | null | undefined;
  assignee?: string | null | undefined;
  parent?: string | null | undefined;
  tags?: string[] | undefined;
  /** Sprint names or ids; `active` is the project's active sprint. Replaces the issue's sprints. */
  sprints?: string[] | undefined;
  startAt?: string | null | undefined;
  dueAt?: string | null | undefined;
  estimateSeconds?: number | null | undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Current ids, plus UUIDs retained from before the id migration. */
const isId = (value: string) => applicationIdPattern.test(value) || UUID.test(value);
const lower = (value: string) => value.trim().toLowerCase();
const KEY = /^([A-Za-z][A-Za-z0-9_]*)-(\d{1,9})$/;
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

export function createPublicApiService(db: Database, appURL: string) {
  const assigneeUser = alias(user, "assignee_user");
  const assigneeIdentity = alias(externalIdentity, "assignee_identity");
  const assigneeLinked = alias(user, "assignee_linked");
  const authorUser = alias(user, "author_user");
  const authorIdentity = alias(externalIdentity, "author_identity");
  const authorLinked = alias(user, "author_linked");
  const parentIssue = alias(issue, "parent_issue");

  const issueURL = (projectId: string, issueId: string) => issueWebURL(appURL, projectId, issueId);

  async function memberProjects(userId: string) {
    return db
      .select({
        id: project.id,
        key: project.key,
        name: project.name,
        state: project.state,
        role: projectMember.role,
      })
      .from(projectMember)
      .innerJoin(project, eq(project.id, projectMember.projectId))
      .where(eq(projectMember.userId, userId))
      .orderBy(asc(project.createdAt), asc(project.id));
  }

  async function resolveProject(userId: string, ref: string) {
    const projects = await memberProjects(userId);
    const byId = projects.find((p) => p.id === ref);
    if (byId) return byId;
    const matches = projects.filter((p) => p.key.toUpperCase() === ref.toUpperCase());
    if (matches.length > 1)
      throw new IssueInputError(
        `Several of your projects use the key ${ref.toUpperCase()}. Use the project id instead.`,
      );
    if (!matches[0]) throw new ProjectAccessError(`Project ${ref} not found.`);
    return matches[0];
  }

  /**
   * Accepts a Spectron key (SP-12) or an issue id. Imported Jira keys are
   * informational only (`jiraKey` in responses) and never resolve an issue.
   */
  async function resolveIssue(userId: string, ref: string, withinProjectId?: string) {
    const projects = (await memberProjects(userId)).filter(
      (p) => !withinProjectId || p.id === withinProjectId,
    );
    const ids = projects.map((p) => p.id);
    if (!ids.length) throw new ProjectAccessError(`Issue ${ref} not found.`);
    const select = {
      id: issue.id,
      projectId: issue.projectId,
      number: issue.number,
      updatedAt: issue.updatedAt,
      deletedAt: issue.deletedAt,
    };
    type Match = { id: string; projectId: string; number: number; updatedAt: Date; deletedAt: Date | null };
    let rows: Match[] = [];
    const raw = ref.trim();
    // Ids first: a 21-character id such as "AbCdEfGhIjKlMnOpQr-12" also
    // matches the key pattern, while keys are at most 20 characters.
    if (isId(raw))
      rows = await db
        .select(select)
        .from(issue)
        .where(and(inArray(issue.projectId, ids), eq(issue.id, raw)));
    const key = KEY.exec(raw);
    if (!rows.length && key) {
      const keyed = projects.filter((p) => p.key.toUpperCase() === key[1]!.toUpperCase());
      if (keyed.length)
        rows = await db
          .select(select)
          .from(issue)
          .where(
            and(
              inArray(issue.projectId, keyed.map((p) => p.id)),
              eq(issue.number, Number(key[2])),
            ),
          );
    }
    if (rows.length > 1)
      throw new IssueInputError(`Several issues match ${ref}. Use the issue id instead.`);
    const row = rows[0];
    if (!row) throw new ProjectAccessError(`Issue ${ref} not found.`);
    const p = projects.find((candidate) => candidate.id === row.projectId)!;
    return { ...row, projectKey: p.key, key: `${p.key}-${row.number}` };
  }

  /**
   * One issue's links, as seen from that issue. The other issue can be in
   * another project. Like the app, links to deleted issues are left out, and so
   * are links into projects the person isn't a member of.
   * Jira links come first, grouped by their wording; Spectron links follow in
   * the order they were made. Reads hold the caller's membership of the
   * issue's project, which also guards links to Jira issues.
   */
  /** Reads as a member of the issue's project; a missing issue and a private one fail alike. */
  async function asIssueMember<T>(userId: string, issueId: string, read: (tx: Executor) => Promise<T>) {
    const [own] = await db.select({ projectId: issue.projectId }).from(issue).where(eq(issue.id, issueId));
    if (!own) throw new ProjectAccessError("Issue not found.");
    return asMember(userId, own.projectId, read).catch((cause: unknown) => {
      throw cause instanceof ProjectAccessError ? new ProjectAccessError("Issue not found.") : cause;
    });
  }
  async function issueLinks(userId: string, issueId: string) {
    return asIssueMember(userId, issueId, (tx) => readLinks(tx, userId, issueId));
  }
  async function readLinks(tx: Executor, userId: string, issueId: string) {
    const rows = await tx
      .select({ link: issueLink })
      .from(issueLink)
      .where(or(eq(issueLink.issueId, issueId), eq(issueLink.targetIssueId, issueId)))
      .orderBy(asc(issueLink.createdAt), asc(issueLink.id));
    const otherId = (link: typeof issueLink.$inferSelect) =>
      link.issueId === issueId ? link.targetIssueId : link.issueId;
    const ids = [...new Set(rows.map((row) => otherId(row.link)).filter((id): id is string => !!id))];
    const others = ids.length
      ? await tx
          .select({
            id: issue.id,
            projectId: issue.projectId,
            number: issue.number,
            title: issue.title,
            projectKey: project.key,
            state: { id: issueState.id, name: issueState.name, category: issueState.trigger },
          })
          .from(issue)
          .innerJoin(project, eq(project.id, issue.projectId))
          .innerJoin(issueState, eq(issueState.id, issue.stateId))
          .innerJoin(
            projectMember,
            and(eq(projectMember.projectId, issue.projectId), eq(projectMember.userId, userId)),
          )
          .where(and(inArray(issue.id, ids), isNull(issue.deletedAt)))
      : [];
    const byId = new Map(others.map((other) => [other.id, other]));
    const links = rows.flatMap(({ link }) => {
      const outbound = link.issueId === issueId;
      const id = otherId(link);
      const other = id ? byId.get(id) : undefined;
      const target = outbound ? link.externalTarget : null;
      if (id ? !other : !target) return [];
      return [
        {
          id: link.id,
          issue: other
            ? {
                id: other.id,
                key: `${other.projectKey}-${other.number}`,
                project: { id: other.projectId, key: other.projectKey },
                title: other.title,
                status: other.state,
                url: issueURL(other.projectId, other.id),
              }
            : null,
          jira: target
            ? { key: target.key, title: target.title, status: target.status, done: target.done }
            : null,
          label: outbound ? link.label : link.targetLabel,
          // Spectron links sent to Jira stay Spectron's: only imported links are Jira's.
          fromJira: link.source === "jira",
        },
      ];
    });
    return links.sort(
      (a, b) => Number(!a.fromJira) - Number(!b.fromJira) || (a.label ?? "").localeCompare(b.label ?? ""),
    );
  }

  /**
   * Links between an issue and another issue, or a Jira key that isn't
   * imported, from either end. Spectron links come first: there is at most
   * one per pair, while Jira may link the same issues several times.
   */
  async function linksBetween(userId: string, issueId: string, other: { issueId: string } | { jiraKey: string }) {
    // Both local ends must be readable: links into other projects are visible
    // only to members of both. Each membership is held for the read.
    return asIssueMember(userId, issueId, async (tx) => {
      if ("issueId" in other) {
        const [visible] = await tx
          .select({ id: issue.id })
          .from(issue)
          .innerJoin(projectMember, and(eq(projectMember.projectId, issue.projectId), eq(projectMember.userId, userId)))
          .where(eq(issue.id, other.issueId))
          .for("share", { of: projectMember });
        if (!visible) return [];
      }
      const pair =
        "issueId" in other
          ? or(
              and(eq(issueLink.issueId, issueId), eq(issueLink.targetIssueId, other.issueId)),
              and(eq(issueLink.issueId, other.issueId), eq(issueLink.targetIssueId, issueId)),
            )
          : and(
              eq(issueLink.issueId, issueId),
              sql`upper(${issueLink.externalTarget}->>'key') = ${other.jiraKey.trim().toUpperCase()}`,
            );
      const rows = await tx
        .select({ id: issueLink.id, source: issueLink.source })
        .from(issueLink)
        .where(pair)
        .orderBy(asc(issueLink.createdAt), asc(issueLink.id));
      return rows
        .map((row) => ({ id: row.id, fromJira: row.source === "jira" }))
        .sort((a, b) => Number(a.fromJira) - Number(b.fromJira));
    });
  }

  type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];
  async function members(projectId: string, exec: Executor = db) {
    return exec
      .select({ id: user.id, name: user.name, email: user.email, role: projectMember.role })
      .from(projectMember)
      .innerJoin(user, eq(user.id, projectMember.userId))
      .where(eq(projectMember.projectId, projectId))
      .orderBy(asc(user.name));
  }

  /** Loads members once and returns a resolver for many references (e.g. comment mentions). */
  async function personResolver(userId: string, projectId: string) {
    const people = await members(projectId);
    return (ref: string) => findPerson(people, userId, ref);
  }
  /** Finds a project member by id, email or "me"; mentions and assignees use the same rules. */
  async function resolvePerson(userId: string, projectId: string, ref: string) {
    return findPerson(await members(projectId), userId, ref);
  }
  function findPerson(
    people: Awaited<ReturnType<typeof members>>,
    userId: string,
    ref: string,
  ) {
    const wanted = ref === "me" ? userId : ref;
    const person =
      people.find((p) => p.id === wanted) ??
      people.find((p) => p.email.toLowerCase() === lower(wanted));
    if (!person)
      throw new IssueInputError(
        `${ref} is not a member of this project. Use a member id or email from GET /api/v1/projects/{project}.`,
      );
    return person;
  }

  async function options(projectId: string, exec: Executor = db) {
    // Sequential on purpose: inside a transaction every query shares one
    // connection, where concurrent client.query() calls are deprecated in pg.
    const states = await exec.select().from(issueState).where(eq(issueState.projectId, projectId)).orderBy(...optionOrder(issueState));
    const priorities = await exec.select().from(issuePriority).where(eq(issuePriority.projectId, projectId)).orderBy(...optionOrder(issuePriority));
    const types = await exec.select().from(issueType).where(eq(issueType.projectId, projectId)).orderBy(...optionOrder(issueType));
    const tags = await exec.select().from(tag).where(eq(tag.projectId, projectId)).orderBy(...optionOrder(tag));
    const fields = await exec
      .select()
      .from(projectField)
      .where(and(eq(projectField.projectId, projectId), isNull(projectField.deletedAt)))
      .orderBy(asc(projectField.createdAt));
    return { states, priorities, types, tags, fields };
  }

  /**
   * Runs project reads while holding the caller's membership (FOR SHARE), so
   * a concurrent removal cannot race them; a committed removal leaves no row.
   */
  async function asMember<T>(userId: string, projectId: string, read: (tx: Executor) => Promise<T>) {
    return db.transaction(async (tx) => {
      const [membership] = await tx
        .select({ userId: projectMember.userId })
        .from(projectMember)
        .where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId)))
        .for("share");
      if (!membership) throw new ProjectAccessError("Project not found.");
      return read(tx);
    });
  }

  function pick<T extends { id: string; name: string; deletedAt: Date | null }>(
    rows: T[],
    ref: string,
    label: string,
  ): T {
    const active = rows.filter((r) => !r.deletedAt);
    const found =
      active.find((r) => r.id === ref) ?? active.find((r) => lower(r.name) === lower(ref));
    if (!found)
      throw new IssueInputError(
        `Unknown ${label} "${ref}". Available: ${active.map((r) => r.name).join(", ") || "none"}.`,
      );
    return found;
  }

  /** Date-only values mean midnight UTC, the same convention as imported Jira due dates. */
  function timestamp(value: string | null | undefined, label: string) {
    if (value === undefined || value === null) return value;
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
    if (!Number.isFinite(Date.parse(normalized)))
      throw new IssueInputError(`${label} must be an ISO date or date-time.`);
    return issueTimestamp(normalized);
  }

  const presentSprint = (s: Sprint) => ({
    id: s.id, name: s.name, state: s.state, goal: s.goal, startAt: s.startAt, endAt: s.endAt, completedAt: s.completedAt,
  });
  /**
   * A sprint by id, by `active`, or by name. Names can repeat over the years,
   * so an open sprint wins over closed ones and the latest closed one over older.
   * Jira can run sprints in parallel, and an import keeps them so: `active` is
   * then the one that started first.
   */
  function pickSprint(sprints: Sprint[], ref: string) {
    const live = sprints.filter((s) => !s.deletedAt);
    const wanted = lower(ref);
    const found =
      live.find((s) => s.id === ref.trim()) ??
      (wanted === "active" ? live.find((s) => s.state === "active") : undefined) ??
      live.find((s) => lower(s.name) === wanted);
    if (found) return found;
    if (wanted === "active") throw new IssueInputError("This project has no active sprint.");
    const open = live.filter((s) => s.state !== "closed").map((s) => s.name);
    throw new IssueInputError(
      `Unknown sprint "${ref}". Open sprints: ${open.join(", ") || "none"}. Closed sprints are in GET /api/v1/projects/{project}.`,
    );
  }
  /** Each issue's sprints in listing order: the active one first, then planned, then closed. */
  async function sprintsOf(issueIds: string[], exec: Executor = db) {
    const byIssue = new Map<string, Sprint[]>();
    if (!issueIds.length) return byIssue;
    const rows = await exec
      .select({ issueId: issueSprint.issueId, sprint })
      .from(issueSprint)
      .innerJoin(sprint, eq(sprint.id, issueSprint.sprintId))
      .where(and(inArray(issueSprint.issueId, issueIds), isNull(sprint.deletedAt)));
    for (const row of rows) byIssue.set(row.issueId, [...(byIssue.get(row.issueId) ?? []), sprintFromRow(row.sprint)]);
    for (const list of byIssue.values()) list.sort(compareSprints);
    return byIssue;
  }
  const issueSprints = (list: Sprint[] | undefined) => (list ?? []).map(({ id, name, state }) => ({ id, name, state }));

  return {
    memberProjects,
    resolveProject,
    resolveIssue,
    resolvePerson,
    personResolver,
    members,
    issueURL,
    issueLinks,
    linksBetween,
    presentSprint,

    /** The project's sprints that aren't deleted: the active one first, then planned, then closed from the latest. */
    async sprints(userId: string, projectId: string) {
      return (await asMember(userId, projectId, (tx) => projectSprints(tx, projectId))).filter((s) => !s.deletedAt);
    },
    /** A sprint by id, by `active`, or by name. */
    async resolveSprint(userId: string, projectId: string, ref: string) {
      return pickSprint(await asMember(userId, projectId, (tx) => projectSprints(tx, projectId)), ref);
    },

    async projectDetail(userId: string, ref: string) {
      const p = await resolveProject(userId, ref);
      const { states, priorities, types, tags, fields, people, sprints } = await asMember(userId, p.id, async (tx) => ({
        ...(await options(p.id, tx)),
        people: await members(p.id, tx),
        sprints: await projectSprints(tx, p.id),
      }));
      const active = <T extends { deletedAt: Date | null }>(rows: T[]) => rows.filter((r) => !r.deletedAt);
      return {
        ...p,
        statuses: active(states).map((s) => ({
          id: s.id,
          name: s.name,
          category: s.trigger,
          isDefault: s.isDefault,
        })),
        priorities: active(priorities).map(({ id, name }) => ({ id, name })),
        types: active(types).map(({ id, name }) => ({ id, name })),
        tags: active(tags).map(({ id, name }) => ({ id, name })),
        // The active sprint first, then planned ones, then closed ones from the latest.
        sprints: sprints.filter((s) => !s.deletedAt).map(presentSprint),
        fields: fields.map(({ id, name, type }) => ({ id, name, type })),
        members: people,
      };
    },

    /** Translates names, keys and emails into the ids the issue service validates. */
    async resolveFields(
      userId: string,
      projectId: string,
      input: PublicIssueInput,
    ): Promise<Partial<IssueFields>> {
      // Option names appear in validation errors, so read them as a member.
      const { states, priorities, types, tags } = await asMember(userId, projectId, (tx) => options(projectId, tx));
      const out: Partial<IssueFields> = {};
      if (input.title !== undefined) out.title = input.title;
      if (input.description !== undefined) out.description = input.description;
      if (input.status !== undefined) out.stateId = pick(states, input.status, "status").id;
      if (input.priority !== undefined)
        out.priorityId = input.priority === null ? null : pick(priorities, input.priority, "priority").id;
      if (input.type !== undefined)
        out.issueTypeId = input.type === null ? null : pick(types, input.type, "type").id;
      if (input.tags !== undefined) out.tagIds = input.tags.map((t) => pick(tags, t, "tag").id);
      if (input.sprints !== undefined) {
        const sprints = input.sprints.length ? await asMember(userId, projectId, (tx) => projectSprints(tx, projectId)) : [];
        out.sprintIds = [...new Set(input.sprints.map((ref) => pickSprint(sprints, ref).id))];
      }
      if (input.assignee !== undefined)
        out.assigneeId =
          input.assignee === null ? null : (await resolvePerson(userId, projectId, input.assignee)).id;
      if (input.parent !== undefined) {
        if (input.parent === null) out.parentId = null;
        else {
          // Prefixes can repeat across projects; the parent must share the child's.
          const parent = await resolveIssue(userId, input.parent, projectId).catch((cause: unknown) => {
            throw cause instanceof ProjectAccessError
              ? new IssueInputError(`Parent ${input.parent} was not found in this project.`)
              : cause;
          });
          out.parentId = parent.id;
        }
      }
      const startAt = timestamp(input.startAt, "startAt");
      if (startAt !== undefined) out.startAt = startAt;
      const finishAt = timestamp(input.dueAt, "dueAt");
      if (finishAt !== undefined) out.finishAt = finishAt;
      if (input.estimateSeconds !== undefined) out.estimateTime = input.estimateSeconds;
      return out;
    },

    async search(userId: string, input: IssueSearch) {
      const all = await memberProjects(userId);
      let scope = all;
      if (input.projects?.length) {
        scope = [];
        for (const ref of input.projects) scope.push(await resolveProject(userId, ref));
      }
      if (!scope.length) return { issues: [], nextOffset: null };
      const where: (SQL | undefined)[] = [inArray(issue.projectId, scope.map((p) => p.id))];
      if (!input.includeDeleted) where.push(isNull(issue.deletedAt));
      if (input.statuses?.length)
        where.push(
          or(
            inArray(issueState.id, input.statuses),
            inArray(sql`lower(${issueState.name})`, input.statuses.map(lower)),
          ),
        );
      if (input.categories?.length) where.push(inArray(issueState.trigger, input.categories));
      const assigned = sql`coalesce(${issue.assigneeId}, ${assigneeIdentity.localUserId})`;
      if (input.assignee === "none")
        where.push(and(isNull(issue.assigneeId), isNull(issue.externalAssigneeId)));
      else if (input.assignee === "me") where.push(sql`${assigned} = ${userId}`);
      else if (input.assignee) {
        const [person] = await db
          .select({ id: user.id })
          .from(user)
          .where(or(eq(user.id, input.assignee), sql`lower(${user.email}) = ${lower(input.assignee)}`));
        // Imported people without a Spectron account are returned with their
        // external identity id, so that id must filter too. An unknown
        // reference simply matches nothing; it must not widen the search.
        where.push(
          or(sql`${assigned} = ${person?.id ?? ""}`, eq(issue.externalAssigneeId, input.assignee)),
        );
      }
      if (input.q?.trim()) where.push(ilike(issue.title, `%${escapeLike(input.q.trim())}%`));
      if (input.sprint?.trim()) {
        const ref = input.sprint.trim();
        const inSprint = (match: SQL | undefined) =>
          sql`exists (select 1 from ${issueSprint} join ${sprint} on ${sprint.id} = ${issueSprint.sprintId}
            where ${issueSprint.issueId} = ${issue.id} and ${sprint.deletedAt} is null and ${match})`;
        if (lower(ref) === "active") where.push(inSprint(eq(sprint.state, "active")));
        // Closed sprints are history: an issue left over from one is not planned anywhere.
        else if (lower(ref) === "none") where.push(sql`not ${inSprint(inArray(sprint.state, ["planned", "active"]))}`);
        else {
          // An id names that sprint alone. A name can repeat over the years, so in each project it
          // names the sprint `pickSprint` would choose: an open one, else the latest closed one.
          const named = await db.select().from(sprint).where(and(
            inArray(sprint.projectId, scope.map((p) => p.id)), isNull(sprint.deletedAt),
            or(eq(sprint.id, ref), sql`lower(${sprint.name}) = ${lower(ref)}`),
          ));
          const chosen = new Map<string, string>();
          for (const row of named.map(sprintFromRow).sort(compareSprints))
            if (row.id === ref || !chosen.has(row.projectId)) chosen.set(row.projectId, row.id);
          // An unknown sprint matches nothing; it must not widen the search.
          where.push(chosen.size ? inSprint(inArray(sprint.id, [...chosen.values()])) : sql`false`);
        }
      }
      if (input.externalKey !== undefined)
        where.push(ilike(issue.externalKey, escapeLike(input.externalKey.trim())));
      const range = (column: Parameters<typeof gte>[0], after?: Date, before?: Date, text = false) => {
        if (after) where.push(gte(column, text ? after.toISOString() : after));
        if (before) where.push(lt(column, text ? before.toISOString() : before));
      };
      range(issue.createdAt, input.createdAfter, input.createdBefore);
      range(issue.updatedAt, input.updatedAfter, input.updatedBefore);
      range(issue.resolvedAt, input.resolvedAfter, input.resolvedBefore);
      range(issue.finishAt, input.dueAfter, input.dueBefore, true);
      range(issue.startAt, input.startAfter, input.startBefore, true);

      const column = {
        created: issue.createdAt,
        updated: issue.updatedAt,
        due: issue.finishAt,
        start: issue.startAt,
        key: issue.number,
        rank: issue.boardRank,
      }[input.sort];
      const direction = input.order === "asc" ? asc : desc;
      const opposite = input.order === "asc" ? desc : asc;
      const keyPrefix = input.sort === "key" ? [direction(project.key)] : [];
      // Board order: equal ranks put the newer issue first, as the board does.
      const rankTieBreak = input.sort === "rank" ? [opposite(issue.number)] : [];
      const rows = await baseQuery()
        // Membership is re-checked in the read itself, not only when scoping.
        .innerJoin(
          projectMember,
          and(eq(projectMember.projectId, issue.projectId), eq(projectMember.userId, userId)),
        )
        .where(and(...where))
        .orderBy(
          // Undated issues go last whichever way dates are sorted.
          ...(input.sort === "due" || input.sort === "start" ? [sql`${column} IS NULL`] : []),
          ...keyPrefix,
          direction(column),
          ...rankTieBreak,
          direction(project.id),
          direction(issue.id),
        )
        .limit(input.limit + 1)
        .offset(input.offset);
      const page = rows.slice(0, input.limit);
      const sprints = await sprintsOf(page.map((row) => row.issue.id));
      return {
        issues: page.map((row) => ({ ...present(row), sprints: issueSprints(sprints.get(row.issue.id)) })),
        nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
      };
    },

    async issue(userId: string, ref: string) {
      const target = await resolveIssue(userId, ref);
      // Re-check membership in the same statement as the read.
      const [row] = await baseQuery()
        .innerJoin(
          projectMember,
          and(eq(projectMember.projectId, issue.projectId), eq(projectMember.userId, userId)),
        )
        .where(eq(issue.id, target.id));
      if (!row) throw new ProjectAccessError(`Issue ${ref} not found.`);
      const [{ fields }, tags, links, sprints] = await Promise.all([
        options(target.projectId),
        db
          .select({ id: tag.id, name: tag.name })
          .from(issueTag)
          .innerJoin(tag, eq(tag.id, issueTag.tagId))
          .where(eq(issueTag.issueId, target.id))
          .orderBy(asc(tag.name)),
        issueLinks(userId, target.id),
        sprintsOf([target.id]),
      ]);
      const values = row.issue.fieldValues ?? {};
      return {
        ...present(row),
        description: row.issue.description,
        tags: tags.map((t) => t.name),
        sprints: issueSprints(sprints.get(target.id)),
        fields: Object.fromEntries(
          fields.filter((f) => f.id in values).map((f) => [f.name, values[f.id]]),
        ),
        links,
      };
    },
  };

  function baseQuery() {
    return db
      .select({
        issue,
        projectKey: project.key,
        state: { id: issueState.id, name: issueState.name, trigger: issueState.trigger },
        priority: { id: issuePriority.id, name: issuePriority.name },
        type: { id: issueType.id, name: issueType.name },
        assigneeUser: { id: assigneeUser.id, name: assigneeUser.name, email: assigneeUser.email },
        assigneeIdentity: { id: assigneeIdentity.id, name: assigneeIdentity.displayName },
        assigneeLinked: { id: assigneeLinked.id, name: assigneeLinked.name, email: assigneeLinked.email },
        authorUser: { id: authorUser.id, name: authorUser.name, email: authorUser.email },
        authorIdentity: { id: authorIdentity.id, name: authorIdentity.displayName },
        authorLinked: { id: authorLinked.id, name: authorLinked.name, email: authorLinked.email },
        parent: { id: parentIssue.id, number: parentIssue.number },
      })
      .from(issue)
      .innerJoin(project, eq(project.id, issue.projectId))
      .innerJoin(issueState, eq(issueState.id, issue.stateId))
      .leftJoin(issuePriority, eq(issuePriority.id, issue.priorityId))
      .leftJoin(issueType, eq(issueType.id, issue.issueTypeId))
      .leftJoin(assigneeUser, eq(assigneeUser.id, issue.assigneeId))
      .leftJoin(assigneeIdentity, eq(assigneeIdentity.id, issue.externalAssigneeId))
      .leftJoin(assigneeLinked, eq(assigneeLinked.id, assigneeIdentity.localUserId))
      .leftJoin(authorUser, eq(authorUser.id, issue.authorId))
      .leftJoin(authorIdentity, eq(authorIdentity.id, issue.externalAuthorId))
      .leftJoin(authorLinked, eq(authorLinked.id, authorIdentity.localUserId))
      .leftJoin(parentIssue, eq(parentIssue.id, issue.parentId));
  }

  type Row = Awaited<ReturnType<ReturnType<typeof baseQuery>["where"]>>[number];
  function person(
    local: { id: string; name: string; email: string } | null,
    identity: { id: string; name: string } | null,
    linked: { id: string; name: string; email: string } | null,
  ) {
    const resolved = local ?? linked;
    if (resolved) return { id: resolved.id, name: resolved.name, email: resolved.email };
    // Imported people who have not joined Spectron yet.
    if (identity) return { id: identity.id, name: identity.name, email: null };
    return null;
  }
  function present(row: Row) {
    const i = row.issue;
    const projectKey = row.projectKey;
    return {
      id: i.id,
      key: `${projectKey}-${i.number}`,
      jiraKey: i.externalKey,
      project: { id: i.projectId, key: projectKey },
      title: i.title,
      status: { id: row.state.id, name: row.state.name, category: row.state.trigger },
      priority: row.priority,
      type: row.type,
      assignee: person(row.assigneeUser, row.assigneeIdentity, row.assigneeLinked),
      author: person(row.authorUser, row.authorIdentity, row.authorLinked),
      parent: row.parent ? { id: row.parent.id, key: `${projectKey}-${row.parent.number}` } : null,
      startAt: issueTimestamp(i.startAt),
      dueAt: issueTimestamp(i.finishAt),
      estimateSeconds: i.estimateTime,
      boardRank: i.boardRank,
      createdAt: i.createdAt.toISOString(),
      updatedAt: i.updatedAt.toISOString(),
      resolvedAt: i.resolvedAt?.toISOString() ?? null,
      deletedAt: i.deletedAt?.toISOString() ?? null,
      url: issueURL(i.projectId, i.id),
    };
  }
}
export type PublicApiService = ReturnType<typeof createPublicApiService>;
export type PublicIssue = Awaited<ReturnType<PublicApiService["issue"]>>;
export type PublicIssueLink = Awaited<ReturnType<PublicApiService["issueLinks"]>>[number];
