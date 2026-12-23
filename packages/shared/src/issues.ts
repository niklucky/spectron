export function issueWebURL(origin: string, projectId: string, issueId: string) {
  return `${origin}/#project/${projectId}/issues/${issueId}`;
}

export const ISSUE_TITLE_MAX_LENGTH = 255;
export const ISSUE_DESCRIPTION_MAX_LENGTH = 1_000_000;
export const issueTriggers = [
  "opened",
  "in_progress",
  "blocked",
  "cancelled",
  "finished",
] as const;
export type IssueTrigger = (typeof issueTriggers)[number];
export type IssueState = {
  id: string;
  projectId: string;
  name: string;
  trigger: IssueTrigger;
  position: number;
  color: string | null;
  /** Priority bars (`bars-0`…`bars-4`), or an issue type's icon name or emoji. */
  icon?: string | null | undefined;
  isDefault: boolean;
  deletedAt: string | null;
};
export type IssuePriority = Omit<IssueState, "trigger" | "isDefault">;
export type IssueType = IssuePriority & { isDefault: boolean };
export type ExternalIdentitySummary = {
  id: string;
  /** Where the identity comes from; "sentry" is the Sentry integration itself, never an assignee. */
  source: "jira" | "tracker" | "sentry";
  externalId: string;
  displayName: string;
  localUserId: string | null;
};
export type IssueSettings = {
  issueTypes?: IssueType[];
  tags?: IssuePriority[];
  /** Every sprint of the project, deleted ones included so history can name them. */
  sprints?: import("./sprints").Sprint[];
  externalIdentities?: ExternalIdentitySummary[];
  jiraConnected?: boolean;
  jiraBaseUrl?: string | null;
  trackerConnected?: boolean;
  fields?: ProjectField[];
  states: IssueState[];
  priorities: IssuePriority[];
};
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type FieldValues = Record<string, JsonValue>;
export const projectFieldTypes = ["text", "date", "datetime", "number", "user", "json"] as const;
export type ProjectField = {
  id: string;
  name: string;
  type: (typeof projectFieldTypes)[number];
  externalId: string | null;
};
export type IssueReadState = {
  activityAt: string;
  seenThrough: string | null;
  mentionedAt: string | null;
};

export function issueAttention({ activityAt, seenThrough, mentionedAt }: IssueReadState) {
  if (mentionedAt && (!seenThrough || mentionedAt > seenThrough)) return "mention";
  if (!seenThrough || activityAt > seenThrough) return "unread";
  return "read";
}

/** `until: null` keeps the issue snoozed until it changes after `snoozedAt`. */
export type IssueSnooze = { until: string | null; snoozedAt: string };
export const ISSUE_SNOOZE_MAX_DAYS = 366;

/**
 * Whether a snooze still hides the issue from Flow. A timed snooze ends at
 * `until`; an "until it changes" snooze ends on any newer activity. A mention
 * of the user deletes the snooze on the server, so it needs no check here.
 */
export function issueSnoozed(
  { snooze, readState }: { snooze?: IssueSnooze | null | undefined; readState?: IssueReadState | undefined },
  now: Date | number = Date.now(),
): boolean {
  if (!snooze) return false;
  const time = typeof now === "number" ? now : now.getTime();
  if (snooze.until && Date.parse(snooze.until) <= time) return false;
  if (!snooze.until && readState && Date.parse(readState.activityAt) > Date.parse(snooze.snoozedAt)) return false;
  return true;
}

/**
 * A link as seen from one issue. `issueId` is the other local issue, or null
 * when the other end is a Jira issue that isn't imported (`external`).
 * `label` is Jira's read-only wording from this side ("blocks"); local links
 * have none and read as "Related" until they are sent to Jira. `fromJira`
 * links were made in Jira and are managed there.
 *
 * The other issue can belong to another project. Links to a project the
 * viewer isn't a member of are left out. Jira links stay within one project:
 * an issue imported by another project shows as its Jira key (`external`).
 */
export type IssueLink = {
  id: string;
  issueId: string | null;
  /** The other local issue, enough to show and open it when its project isn't loaded. */
  issue: LinkedIssue | null;
  /** `title` and `status` are only kept for issues in the connected Jira project. */
  external: { key: string; title: string | null; status: string | null; done: boolean } | null;
  label: string | null;
  fromJira: boolean;
};
export type LinkedIssue = {
  projectId: string;
  key: string;
  title: string;
  state: { name: string; trigger: IssueTrigger; color: string | null } | null;
};

/** An image attachment shown as the cover of the issue's board card. */
export type IssueCover = { projectFileId: string; filename: string };

export type IssueSummary = {
  readState?: IssueReadState;
  /** The issue's first image file (its own attachments first, then files posted with comments); only the issue list fills it in. */
  cover?: IssueCover | null;
  attachmentCount?: number;
  links?: IssueLink[];
  snooze?: IssueSnooze | null;
  issueTypeId?: string | null;
  tagIds?: string[];
  /** Every sprint the issue is in, closed ones it was carried over from included. */
  sprintIds?: string[];
  /** By closed sprint, how the issue stood when that sprint was closed; only the issue list fills it in. */
  sprintResults?: Record<string, import("./sprints").SprintResult>;
  /** Place in its board column: lower is higher up. See `compareBoardRank`. */
  boardRank?: number;
  author?: { name: string; image: string | null } | null;
  assignee?: { name: string; image: string | null } | null;
  lastActivity?: {
    actorName: string;
    actorImage: string | null;
    preview: string;
    createdAt: string;
  } | null;
  estimateTime?: number | null;
  startAt?: string | null;
  finishAt?: string | null;
  externalId?: string | null;
  externalKey?: string | null;
  trackerKey?: string | null;
  fieldValues?: FieldValues;
  id: string;
  projectId: string;
  parentId: string | null;
  number: number;
  key: string;
  title: string;
  description: string;
  authorId: string;
  assigneeId: string | null;
  stateId: string;
  priorityId: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
  deletedAt: string | null;
};
export type IssueFields = Pick<
  IssueSummary,
  | "issueTypeId"
  | "tagIds"
  | "sprintIds"
  | "title"
  | "description"
  | "parentId"
  | "assigneeId"
  | "stateId"
  | "priorityId"
  | "estimateTime"
  | "startAt"
  | "finishAt"
  | "fieldValues"
>;
export type HistoryValue =
  | string
  | number
  | boolean
  | null
  | HistoryValue[]
  | { [key: string]: HistoryValue };
export type HistoryChanges = Record<
  string,
  { before: HistoryValue; after: HistoryValue }
>;
export type IssueHistoryEntry = {
  id: string;
  issueId: string;
  entityType: "issue" | "attachment" | "comment" | "worklog" | "link";
  entityId: string | null;
  actorUserId: string;
  actorName: string;
  action: "created" | "updated" | "deleted" | "restored";
  changes: HistoryChanges;
  createdAt: string;
};
/**
 * The other end of a link as history saw it: `changes.link` holds one before
 * and/or after, so the entry reads without the link row.
 */
export type HistoryLinkRef = {
  /** The linked Spectron issue; null for a Jira issue that isn't imported. */
  issueId: string | null;
  /**
   * The linked issue's project. Entries naming another project are shown only
   * to its members, as its links are; null for a Jira issue that isn't imported.
   */
  projectId: string | null;
  key: string;
  title: string | null;
  /** Jira's wording from this side, e.g. "blocks"; null for Spectron links. */
  label: string | null;
};
export function historyLinkRef(value: HistoryValue | undefined): HistoryLinkRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.key !== "string") return null;
  const text = (v: HistoryValue | undefined) => (typeof v === "string" ? v : null);
  return { issueId: text(value.issueId), projectId: text(value.projectId), key: value.key, title: text(value.title), label: text(value.label) };
}
/** "linked SP-12 Title (blocks)", "unlinked …" or "updated the link to …". */
export function linkHistoryText(entry: Pick<IssueHistoryEntry, "action" | "changes">): string {
  const before = historyLinkRef(entry.changes.link?.before);
  const after = historyLinkRef(entry.changes.link?.after);
  const ref = entry.action === "deleted" ? (before ?? after) : (after ?? before);
  const verb = entry.action === "created" ? "linked" : entry.action === "deleted" ? "unlinked" : "updated the link to";
  if (!ref) return `${verb} an issue`;
  return [verb, ref.key, ref.title, ref.label && `(${ref.label})`].filter(Boolean).join(" ");
}
export type IssueOptionInput = {
  projectId: string;
  kind: "state" | "priority" | "type" | "tag";
  id?: string | undefined;
  name: string;
  /** Omit to append a new option, or to keep an existing option's place. */
  position?: number | undefined;
  /** Color and icon left out keep their current values. */
  color?: string | null | undefined;
  icon?: string | null | undefined;
  trigger?: IssueTrigger | undefined;
  isDefault?: boolean | undefined;
};
export type IssueOptionKind = IssueOptionInput["kind"];
/** An appearance change; a field left out stays as it is. */
export type IssueOptionStyleInput = {
  projectId: string;
  kind: IssueOptionKind;
  id: string;
  color?: string | null | undefined;
  icon?: string | null | undefined;
};
/** Moves option `id` before `beforeId`, or to the end when it is null. */
export type IssueOptionMoveInput = {
  projectId: string;
  kind: IssueOptionKind;
  id: string;
  beforeId: string | null;
};

/** Urgency icons: four bars from short to tall, the first N filled. */
export const priorityIcons = ["bars-0", "bars-1", "bars-2", "bars-3", "bars-4"] as const;
export type PriorityIcon = (typeof priorityIcons)[number];
/** Drawn icons an issue type can use; any single emoji works too. */
export const issueTypeIcons = ["bug", "sparkle", "check-circle", "bookmark", "zap", "wrench", "flask", "flag", "layers", "question"] as const;
export type IssueTypeIcon = (typeof issueTypeIcons)[number];
/** Named option colors. Priorities choose from the first six. */
export const optionColors = [
  { name: "Gray", value: "#8b929c" },
  { name: "Green", value: "#3fae6a" },
  { name: "Blue", value: "#3b82f6" },
  { name: "Yellow", value: "#e5b31a" },
  { name: "Orange", value: "#f07c2e" },
  { name: "Red", value: "#e5484d" },
  { name: "Purple", value: "#8e5cf0" },
  { name: "Pink", value: "#e05a9f" },
  { name: "Teal", value: "#12a5a5" },
  { name: "Indigo", value: "#5b63d3" },
] as const;
export const priorityColors = optionColors.slice(0, 6);
// One recommended emoji, keycaps, flags and ZWJ sequences included. The `v`
// flag is newer than some supported browsers (Safari 16, Chrome 111), so it is
// built at runtime with a looser fallback; the server always has the exact one.
const singleEmoji = (() => {
  try {
    return new RegExp("^\\p{RGI_Emoji}$", "v");
  } catch {
    return /^(?:[#*0-9]\ufe0f?\u20e3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}\ufe0f?\p{Emoji_Modifier}?(?:\u200d\p{Extended_Pictographic}\ufe0f?\p{Emoji_Modifier}?)*)$/u;
  }
})();
export const isEmojiIcon = (icon: string) => icon.length <= 16 && singleEmoji.test(icon);
/** Whether `icon` suits an option of this kind; states and tags have none. */
export function isOptionIcon(kind: IssueOptionKind, icon: string | null | undefined): boolean {
  if (icon == null) return true;
  if (kind === "priority") return (priorityIcons as readonly string[]).includes(icon);
  if (kind === "type") return (issueTypeIcons as readonly string[]).includes(icon) || isEmojiIcon(icon);
  return false;
}

export const builtInIssueFields = [
  {
    id: "issue:estimateTime",
    name: "Estimate time",
    type: "number",
    key: "estimateTime",
  },
  { id: "issue:startAt", name: "Start at", type: "date", key: "startAt" },
  {
    id: "issue:finishAt",
    name: "Finish at / deadline",
    type: "date",
    key: "finishAt",
  },
] as const;
export function builtInIssueField(id: string) {
  return builtInIssueFields.find((field) => field.id === id);
}
export function issueTimestamp(
  value: string | null | undefined,
): string | null {
  return value == null ? null : new Date(value).toISOString();
}
export function validateIssueTiming(input: {
  estimateTime?: number | null | undefined;
  startAt?: string | null | undefined;
  finishAt?: string | null | undefined;
}) {
  if (
    input.estimateTime != null &&
    (!Number.isInteger(input.estimateTime) ||
      input.estimateTime < 0 ||
      input.estimateTime > 2147483647)
  )
    throw new Error(
      "Estimate time must be a non-negative whole number of seconds.",
    );
  for (const key of ["startAt", "finishAt"] as const) {
    const value = input[key];
    if (
      value != null &&
      (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value) ||
        !Number.isFinite(Date.parse(value)))
    )
      throw new Error("Enter a valid start or finish date/time.");
  }
  if (
    input.startAt &&
    input.finishAt &&
    Date.parse(input.finishAt) < Date.parse(input.startAt)
  )
    throw new Error("Finish at must be on or after Start at.");
}
