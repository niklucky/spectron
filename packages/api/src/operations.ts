/**
 * Agent-facing operations shared by the REST API (/api/v1) and the MCP server
 * (/api/mcp). Each transport parses its own input format, then calls these
 * with the acting user's id, so both behave identically.
 */
import { z } from "zod";
import {
  FileInputError,
  IssueInputError,
  ProjectAccessError,
  issueSortFields,
  type CommentService,
  type FileService,
  type IssueService,
  type IssueSortField,
  type PublicApiService,
  type SprintService,
  type SprintTotals,
} from "@spectron/backend";
import {
  applicationIdPattern,
  boardEdges,
  issueTriggers,
  ISSUE_DESCRIPTION_MAX_LENGTH,
  ISSUE_TITLE_MAX_LENGTH,
  ISSUE_SPRINTS_MAX,
  SPRINT_GOAL_MAX_LENGTH,
  SPRINT_NAME_MAX_LENGTH,
  sprintStates,
  type CommentBody,
  type CommentSummary,
  type IssueTrigger,
  type ProjectFileSummary,
} from "@spectron/shared";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const id = z.string().regex(applicationIdPattern);
const nullableDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).nullable();
export const instant = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform((value) => new Date(value));
export const sortPattern = new RegExp(`^-?(${issueSortFields.join("|")})$`);
export const sortMessage = `Sort by ${issueSortFields.join(", ")}; prefix with - for descending.`;

const issueFields = {
  description: z.string().max(ISSUE_DESCRIPTION_MAX_LENGTH).optional(),
  status: z.string().min(1).max(80).optional(),
  priority: z.string().min(1).max(80).nullable().optional(),
  type: z.string().min(1).max(80).nullable().optional(),
  assignee: z.string().min(1).max(254).nullable().optional(),
  parent: z.string().min(1).max(64).nullable().optional(),
  tags: z.array(z.string().min(1).max(80)).max(100).optional(),
  sprints: z
    .array(z.string().min(1).max(SPRINT_NAME_MAX_LENGTH))
    .max(ISSUE_SPRINTS_MAX)
    .optional()
    .describe("Replaces the issue's sprints. Sprint names or ids; \"active\" is the project's active sprint. [] takes it out of every sprint."),
  startAt: nullableDate.optional(),
  dueAt: nullableDate.optional(),
  estimateSeconds: z.number().int().min(0).max(2147483647).nullable().optional(),
};
export const createIssueInput = z
  .object({
    project: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(ISSUE_TITLE_MAX_LENGTH),
    attachments: z.array(id).max(20).optional(),
    ...issueFields,
  })
  .strict();
export const updateIssueFields = z
  .object({
    title: z.string().trim().min(1).max(ISSUE_TITLE_MAX_LENGTH).optional(),
    expectedUpdatedAt: z.iso.datetime().optional(),
    ...issueFields,
  })
  .strict();
export const updateIssueInput = updateIssueFields.refine(
  (input) => Object.keys(input).some((key) => key !== "expectedUpdatedAt"),
  "Send at least one field to change.",
);
export const createCommentInput = z
  .object({
    body: z.string().max(100000).default(""),
    parentId: id.nullable().optional(),
    attachments: z.array(id).max(20).default([]),
  })
  .strict();
const neighbour = z.string().trim().min(1).max(64);
export const reorderIssueFields = z
  .object({
    above: neighbour.optional().describe("Put the issue right above this one (key such as SP-3, or id). It must be in the same status."),
    below: neighbour.optional().describe("Put the issue right below this one. It must be in the same status."),
    to: z.enum(boardEdges).optional().describe("Or send it to the top or bottom of its status column."),
  })
  .strict();
const oneBoardPlace = (input: z.infer<typeof reorderIssueFields>) =>
  [input.above, input.below, input.to].filter((value) => value !== undefined).length === 1;
export const boardPlaceMessage = "Send one of above, below or to.";
export const reorderIssueInput = reorderIssueFields.refine(oneBoardPlace, boardPlaceMessage);
export const linkIssueInput = z
  .object({ target: z.string().trim().min(1).max(64).describe("The other issue: Spectron key such as SP-13, or its id.") })
  .strict();

const sprintDay = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).nullable();
const sprintFields = {
  goal: z.string().max(SPRINT_GOAL_MAX_LENGTH).optional().describe("What the sprint should achieve."),
  startAt: sprintDay.optional().describe("An ISO date (2026-12-07, the start of that day UTC) or date-time. null clears it."),
  endAt: sprintDay.optional().describe("The planned end: an ISO date (2026-12-11, the end of that day UTC) or date-time. null clears it."),
};
const sprintName = z.string().trim().min(1).max(SPRINT_NAME_MAX_LENGTH);
export const createSprintInput = z.object({ name: sprintName, ...sprintFields }).strict();
export const updateSprintFields = z.object({ name: sprintName.optional(), ...sprintFields }).strict();
export const updateSprintInput = updateSprintFields.refine((input) => Object.keys(input).length > 0, "Send at least one field to change.");
export const closeSprintInput = z
  .object({
    moveUnfinishedTo: z.string().trim().min(1).max(SPRINT_NAME_MAX_LENGTH).nullable().optional()
      .describe("A planned sprint (name or id) that the unfinished issues are also added to. Leave out to move nothing."),
  })
  .strict();
export const sprintStateFilter = z.enum([...sprintStates, "open"]);
/** Date-only values mean the whole day: a sprint starts at its beginning and ends at its end, UTC. */
const sprintInstant = (value: string | null | undefined, edge: "start" | "end") =>
  value == null ? value : /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T${edge === "start" ? "00:00:00" : "23:59:59"}.000Z` : new Date(value).toISOString();

export type IssueSearchParams = {
  projects?: string[] | undefined;
  statuses?: string[] | undefined;
  statusCategories?: string[] | undefined;
  assignee?: string | undefined;
  q?: string | undefined;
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
  sort: string;
  limit: number;
  cursor?: string | undefined;
};

/** `<@member-id>` or `<@email>` in comment text become mentions. */
const MENTION = /<@([^<>\s]{1,254})>/g;
const cursor = {
  encode: (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url"),
  decode<T>(raw: string | undefined, schema: z.ZodType<T>): T | undefined {
    if (!raw) return undefined;
    try {
      return schema.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    } catch {
      throw new ApiError(400, "invalid_cursor", "The cursor is invalid. Start again without it.");
    }
  },
};

export function createOperations({
  publicApi,
  issues,
  sprints,
  comments,
  files,
  appURL,
}: {
  publicApi: PublicApiService;
  issues: IssueService;
  sprints: SprintService;
  comments: CommentService;
  files: FileService;
  appURL: string;
}) {
  const presentFile = (
    f: Pick<ProjectFileSummary, "projectFileId" | "projectId" | "filename" | "contentType" | "sizeBytes" | "createdAt">,
  ) => ({
    id: f.projectFileId,
    filename: f.filename,
    contentType: f.contentType,
    sizeBytes: f.sizeBytes,
    createdAt: f.createdAt,
    url: `${appURL}/api/v1/projects/${f.projectId}/files/${f.projectFileId}`,
  });
  const presentComment = (comment: CommentSummary) => {
    const mentions = new Map<string, string>();
    const body = comment.body
      .map((node) => {
        if (node.type === "text") return node.text;
        mentions.set(node.userId, node.label);
        return `<@${node.userId}>`;
      })
      .join("");
    return {
      id: comment.id,
      parentId: comment.parentId,
      author: { id: comment.authorId, name: comment.authorName },
      body: comment.deletedAt ? "" : body,
      mentions: [...mentions].map(([id, name]) => ({ id, name })),
      attachments: comment.attachments.map((f) => presentFile(f)),
      replyCount: comment.replyCount,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      deletedAt: comment.deletedAt,
    };
  };

  /**
   * The other end of a link. An exact issue id wins in any of the caller's
   * projects; a key is looked up in the issue's own project first, since key
   * prefixes can repeat.
   */
  const resolveOther = async (userId: string, projectId: string, ref: string) => {
    const byId = await publicApi.resolveIssue(userId, ref).catch((cause: unknown) => {
      if (cause instanceof ProjectAccessError || cause instanceof IssueInputError) return undefined;
      throw cause;
    });
    if (byId?.id === ref.trim()) return byId;
    return publicApi.resolveIssue(userId, ref, projectId).catch((cause: unknown) => {
      if (!(cause instanceof ProjectAccessError)) throw cause;
      return publicApi.resolveIssue(userId, ref);
    });
  };

  const sprintTotals = (totals?: SprintTotals) => ({
    issues: totals?.issues ?? { total: 0, done: 0, open: 0, cancelled: 0 },
    estimateSeconds: totals?.estimate ?? { total: 0, done: 0, open: 0 },
  });
  /** A sprint named in a path: unknown is "not found", with the open sprints listed. */
  const sprintIn = async (userId: string, projectRef: string, ref: string) => {
    const p = await publicApi.resolveProject(userId, projectRef);
    try {
      return { p, sprint: await publicApi.resolveSprint(userId, p.id, ref) };
    } catch (cause) {
      if (cause instanceof IssueInputError) throw new ProjectAccessError(cause.message);
      throw cause;
    }
  };

  return {
    presentFile,
    projects: (userId: string) => publicApi.memberProjects(userId),
    project: (userId: string, ref: string) => publicApi.projectDetail(userId, ref),
    resolveProject: (userId: string, ref: string) => publicApi.resolveProject(userId, ref),
    resolveIssue: (userId: string, ref: string) => publicApi.resolveIssue(userId, ref),

    async searchIssues(userId: string, params: IssueSearchParams) {
      const invalid = params.statusCategories?.find((v) => !(issueTriggers as readonly string[]).includes(v));
      if (invalid)
        throw new ApiError(400, "invalid_request", `statusCategory must be one of ${issueTriggers.join(", ")}.`);
      if (!sortPattern.test(params.sort)) throw new ApiError(400, "invalid_request", sortMessage);
      const offset =
        cursor.decode(params.cursor, z.object({ offset: z.number().int().min(0).max(1_000_000) }))?.offset ?? 0;
      const result = await publicApi.search(userId, {
        projects: params.projects,
        statuses: params.statuses,
        categories: params.statusCategories as IssueTrigger[] | undefined,
        assignee: params.assignee,
        q: params.q,
        sprint: params.sprint,
        externalKey: params.externalKey,
        createdAfter: params.createdAfter,
        createdBefore: params.createdBefore,
        updatedAfter: params.updatedAfter,
        updatedBefore: params.updatedBefore,
        resolvedAfter: params.resolvedAfter,
        resolvedBefore: params.resolvedBefore,
        dueAfter: params.dueAfter,
        dueBefore: params.dueBefore,
        startAfter: params.startAfter,
        startBefore: params.startBefore,
        sort: params.sort.replace(/^-/, "") as IssueSortField,
        order: params.sort.startsWith("-") ? "desc" : "asc",
        limit: params.limit,
        offset,
      });
      return {
        issues: result.issues,
        nextCursor: result.nextOffset === null ? null : cursor.encode({ offset: result.nextOffset }),
      };
    },

    getIssue: (userId: string, ref: string) => publicApi.issue(userId, ref),

    async listLinks(userId: string, ref: string) {
      const target = await publicApi.resolveIssue(userId, ref);
      return { links: await publicApi.issueLinks(userId, target.id) };
    },

    /**
     * Links two issues through the issue service, which owns the rules (no
     * duplicates, not deleted, active projects). The other issue can be in any
     * project the caller is a member of.
     */
    async linkIssues(userId: string, ref: string, otherRef: string) {
      const source = await publicApi.resolveIssue(userId, ref);
      const other = await resolveOther(userId, source.projectId, otherRef);
      const { id: linkId } = await issues.link(userId, source.projectId, source.id, other.id);
      // Read back so the response matches the links in GET /issues/{issue}.
      const created = (await publicApi.issueLinks(userId, source.id)).find((link) => link.id === linkId);
      if (!created) throw new ApiError(404, "not_found", "Link not found.");
      return created;
    },

    /**
     * Removes the link between two issues, addressed by the other issue's key
     * rather than a link id. The other issue is looked up like a link target:
     * in the source's project first, then in the caller's other projects. A key
     * that names no issue there (or several) may still be a Jira issue that
     * isn't imported. The issue service refuses links that come from Jira.
     */
    async unlinkIssues(userId: string, ref: string, otherRef: string) {
      const source = await publicApi.resolveIssue(userId, ref);
      let other: Awaited<ReturnType<typeof publicApi.resolveIssue>> | undefined;
      let unresolved: ProjectAccessError | IssueInputError | undefined;
      try {
        other = await resolveOther(userId, source.projectId, otherRef);
      } catch (cause) {
        if (!(cause instanceof ProjectAccessError || cause instanceof IssueInputError)) throw cause;
        unresolved = cause;
      }
      let found = other ? await publicApi.linksBetween(userId, source.id, { issueId: other.id }) : [];
      // A Jira issue that isn't imported is addressed by its Jira key.
      if (!found.length) found = await publicApi.linksBetween(userId, source.id, { jiraKey: otherRef });
      const link = found[0];
      if (!link) throw unresolved ?? new ProjectAccessError(`${source.key} and ${other!.key} aren't linked.`);
      await issues.unlink(userId, source.projectId, link.id);
      return { links: await publicApi.issueLinks(userId, source.id) };
    },

    async createIssue(userId: string, input: z.infer<typeof createIssueInput>) {
      const p = await publicApi.resolveProject(userId, input.project);
      const { project: _, attachments, title, ...fields } = input;
      const resolved = await publicApi.resolveFields(userId, p.id, fields);
      const created = await issues.create(userId, {
        ...resolved,
        projectId: p.id,
        title,
        projectFileIds: attachments,
      }, "bot");
      return publicApi.issue(userId, created.id);
    },

    async updateIssue(userId: string, ref: string, input: z.infer<typeof updateIssueInput>) {
      const target = await publicApi.resolveIssue(userId, ref);
      const { expectedUpdatedAt, ...fields } = input;
      const resolved = await publicApi.resolveFields(userId, target.projectId, fields);
      await issues.update(userId, {
        ...resolved,
        projectId: target.projectId,
        id: target.id,
        // Without a version the edit applies to whatever is current: only the
        // fields sent are written, so concurrent edits to other fields survive.
        expectedUpdatedAt,
      }, "bot");
      return publicApi.issue(userId, target.id);
    },

    /**
     * Moves an issue up or down its board column without changing anything
     * else about it. The neighbour is looked up in the issue's own project.
     */
    async reorderIssue(userId: string, ref: string, input: z.infer<typeof reorderIssueFields>) {
      if (!oneBoardPlace(input)) throw new ApiError(400, "invalid_request", boardPlaceMessage);
      const target = await publicApi.resolveIssue(userId, ref);
      const near = async (other: string | undefined) => {
        if (other === undefined) return undefined;
        try {
          return (await publicApi.resolveIssue(userId, other, target.projectId)).id;
        } catch (cause) {
          if (cause instanceof ProjectAccessError) throw new IssueInputError(`${other} isn't an issue in ${target.projectKey}.`);
          throw cause;
        }
      };
      await issues.reorder(userId, {
        projectId: target.projectId,
        id: target.id,
        before: await near(input.above),
        after: await near(input.below),
        edge: input.to,
      });
      return publicApi.issue(userId, target.id);
    },

    /**
     * Sprints of a project with their progress: the active one first, then
     * planned ones, then closed ones from the latest. `state` narrows the list;
     * `open` is planned and active together.
     */
    async listSprints(userId: string, projectRef: string, options: { state?: z.infer<typeof sprintStateFilter> | undefined; limit?: number | undefined } = {}) {
      const p = await publicApi.resolveProject(userId, projectRef);
      const [all, totals] = await Promise.all([publicApi.sprints(userId, p.id), sprints.totals(userId, p.id)]);
      const wanted = all.filter((s) => !options.state || (options.state === "open" ? s.state !== "closed" : s.state === options.state));
      return {
        sprints: wanted.slice(0, options.limit ?? 50).map((s) => ({ ...publicApi.presentSprint(s), ...sprintTotals(totals.get(s.id)) })),
        total: wanted.length,
      };
    },

    /** One sprint with its progress and, once it has started, its burndown. */
    async getSprint(userId: string, projectRef: string, ref: string) {
      const { p, sprint } = await sprintIn(userId, projectRef, ref);
      const scope = { projectId: p.id, id: sprint.id };
      const [current, burndown] = await Promise.all([sprints.get(userId, scope), sprints.burndown(userId, scope)]);
      return { ...publicApi.presentSprint(current), ...sprintTotals(current), burndown };
    },

    async createSprint(userId: string, projectRef: string, input: z.infer<typeof createSprintInput>) {
      const p = await publicApi.resolveProject(userId, projectRef);
      const created = await sprints.save(userId, {
        projectId: p.id, name: input.name, goal: input.goal,
        startAt: sprintInstant(input.startAt, "start"), endAt: sprintInstant(input.endAt, "end"),
      });
      return { ...publicApi.presentSprint(created), ...sprintTotals() };
    },

    async updateSprint(userId: string, projectRef: string, ref: string, input: z.infer<typeof updateSprintInput>) {
      const { p, sprint } = await sprintIn(userId, projectRef, ref);
      const saved = await sprints.save(userId, {
        projectId: p.id, id: sprint.id, name: input.name ?? sprint.name, goal: input.goal,
        startAt: sprintInstant(input.startAt, "start"), endAt: sprintInstant(input.endAt, "end"),
      });
      return { ...publicApi.presentSprint(saved), ...sprintTotals(await sprints.get(userId, { projectId: p.id, id: saved.id })) };
    },

    async startSprint(userId: string, projectRef: string, ref: string) {
      const { p, sprint } = await sprintIn(userId, projectRef, ref);
      const started = await sprints.start(userId, { projectId: p.id, id: sprint.id }, "bot");
      return { ...publicApi.presentSprint(started), ...sprintTotals(await sprints.get(userId, { projectId: p.id, id: started.id })) };
    },

    /** Closes the active sprint; with `moveUnfinishedTo`, its unfinished issues are also added to that planned sprint. */
    async closeSprint(userId: string, projectRef: string, ref: string, input: z.infer<typeof closeSprintInput>) {
      const { p, sprint } = await sprintIn(userId, projectRef, ref);
      const target = input.moveUnfinishedTo ? await publicApi.resolveSprint(userId, p.id, input.moveUnfinishedTo) : null;
      const closed = await sprints.close(userId, { projectId: p.id, id: sprint.id, moveOpenTo: target?.id ?? null }, "bot");
      return {
        ...publicApi.presentSprint(closed.sprint),
        ...sprintTotals(await sprints.get(userId, { projectId: p.id, id: sprint.id })),
        carriedOver: { count: closed.moved, to: target && closed.moved ? { id: target.id, name: target.name } : null },
      };
    },

    /** Deletes a sprint. Its issues stay; they are only taken out of it. */
    async deleteSprint(userId: string, projectRef: string, ref: string) {
      const { p, sprint } = await sprintIn(userId, projectRef, ref);
      await sprints.remove(userId, { projectId: p.id, id: sprint.id }, "bot");
      return { deleted: { id: sprint.id, name: sprint.name } };
    },

    async listComments(userId: string, ref: string, options: { parentId?: string | undefined; cursor?: string | undefined }) {
      const target = await publicApi.resolveIssue(userId, ref);
      const after = cursor.decode(options.cursor, z.object({ createdAt: z.iso.datetime(), id }).strict());
      const page = await comments.list(userId, {
        projectId: target.projectId,
        issueId: target.id,
        parentId: options.parentId ? id.parse(options.parentId) : null,
        cursor: after,
      });
      return {
        comments: page.comments.map((comment) => presentComment(comment)),
        nextCursor: page.nextCursor ? cursor.encode(page.nextCursor) : null,
      };
    },

    async addComment(userId: string, ref: string, input: z.infer<typeof createCommentInput>) {
      const target = await publicApi.resolveIssue(userId, ref);
      const matches = [...input.body.matchAll(MENTION)];
      // Each mention adds up to two nodes; the comment service allows 1,000.
      if (matches.length > 400)
        throw new ApiError(422, "invalid_input", "Mention at most 400 people in one comment.");
      const findPerson = matches.length ? await publicApi.personResolver(userId, target.projectId) : null;
      const body: CommentBody = [];
      let position = 0;
      for (const match of matches) {
        const person = findPerson!(match[1]!);
        if (match.index > position) body.push({ type: "text", text: input.body.slice(position, match.index) });
        body.push({ type: "mention", userId: person.id, label: person.name });
        position = match.index + match[0].length;
      }
      if (position < input.body.length) body.push({ type: "text", text: input.body.slice(position) });
      const scope = { projectId: target.projectId, issueId: target.id };
      // Comments list oldest first; start the read-back just before this write.
      const since = { createdAt: new Date(Date.now() - 60_000).toISOString(), id: "" };
      const { id: commentId } = await comments.save(userId, {
        ...scope,
        parentId: input.parentId ?? null,
        body,
        files: input.attachments.map((projectFileId) => ({ projectId: target.projectId, projectFileId })),
      }, "bot");
      // Read back through the normal listing so the response matches GET.
      let created: CommentSummary | undefined;
      let next: { createdAt: string; id: string } | undefined = since;
      do {
        const page = await comments.list(userId, { ...scope, parentId: input.parentId ?? null, cursor: next });
        created = page.comments.find((comment) => comment.id === commentId);
        next = page.nextCursor ?? undefined;
      } while (!created && next);
      if (!created) throw new ApiError(404, "not_found", "Comment not found.");
      return presentComment(created);
    },

    async listAttachments(userId: string, ref: string) {
      const target = await publicApi.resolveIssue(userId, ref);
      const rows = await files.attachments(userId, target.projectId, target.id);
      return { attachments: rows.map((row) => presentFile(row)) };
    },

    /**
     * Stores a file in a project, optionally attaching it to an issue in the
     * same transaction so nothing is published if the issue cannot take it.
     */
    async uploadFile(
      userId: string,
      input: {
        projectId: string;
        filename: string;
        body: ReadableStream<Uint8Array>;
        length?: number | undefined;
        attachToIssueId?: string | undefined;
      },
    ) {
      if (input.length === 0) throw new FileInputError("Empty files cannot be uploaded.");
      return presentFile(
        await files.upload(userId, input.projectId, input.filename, input.body, input.length, {
          attachToIssueId: input.attachToIssueId,
        }),
      );
    },

    async linkFile(userId: string, ref: string, fileId: string) {
      const target = await publicApi.resolveIssue(userId, ref);
      // The response comes from the write itself, so a concurrent unlink
      // cannot turn a committed link into a 404.
      const linked = await files.link(userId, {
        projectId: target.projectId,
        issueId: target.id,
        sourceProjectId: target.projectId,
        projectFileId: fileId,
      });
      return presentFile(linked.file);
    },
  };
}
export type Operations = ReturnType<typeof createOperations>;
