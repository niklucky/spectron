/** Response shapes from /api/v1 that the text output reads (docs/api.md). */
export type Named = { id: string; name: string };
export type Person = { id: string; name: string; email: string | null };
export type Project = { id: string; key: string; name: string; state?: string; role?: string };
/** A link as seen from one issue: another issue, or a Jira issue that isn't imported. */
export type IssueLink = {
  id: string;
  issue: { id: string; key: string; project: { id: string; key: string }; title: string; status: Named & { category: string }; url: string } | null;
  jira: { key: string; title: string | null; status: string | null; done: boolean } | null;
  label: string | null;
  fromJira: boolean;
};
export type Issue = {
  id: string;
  key: string;
  jiraKey: string | null;
  project: { id: string; key: string };
  title: string;
  description?: string;
  status: Named & { category: string };
  priority: Named | null;
  type: Named | null;
  assignee: Person | null;
  author: Person | null;
  parent: { id: string; key: string } | null;
  tags?: string[];
  sprints?: (Named & { state: string })[];
  fields?: Record<string, unknown>;
  links?: IssueLink[];
  startAt: string | null;
  dueAt: string | null;
  resolvedAt?: string | null;
  estimateSeconds: number | null;
  boardRank?: number;
  createdAt: string;
  updatedAt: string;
  url: string;
};
export type StoredFile = { id: string; filename: string; contentType: string; sizeBytes: number; createdAt: string; url: string };
export type Comment = {
  id: string;
  parentId: string | null;
  author: { id: string; name: string };
  body: string;
  mentions: Named[];
  attachments: StoredFile[];
  replyCount: number;
  createdAt: string;
  deletedAt: string | null;
};
export type ProjectDetail = Project & {
  statuses: (Named & { category: string; isDefault: boolean })[];
  priorities: Named[];
  types: Named[];
  tags: Named[];
  sprints?: (Named & { state: string; startAt: string | null; endAt: string | null })[];
  fields: (Named & { type: string })[];
  members: Person[];
};

export type Sprint = Named & {
  state: string;
  goal: string;
  startAt: string | null;
  endAt: string | null;
  completedAt: string | null;
  issues: { total: number; done: number; open: number; cancelled: number };
  /** Missing on a server older than this CLI. */
  estimateSeconds?: { total: number; done: number; open: number };
};
export type SprintDetail = Sprint & {
  burndown: {
    startScope: number;
    added: number;
    approximate: boolean;
    days: { date: string; remaining: number | null; ideal: number | null }[];
  } | null;
};

export const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : "");
const minute = (value: string) => value.slice(0, 16).replace("T", " ");

export function duration(seconds: number | null) {
  if (seconds === null) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join(" ") || "0m";
}

/** `1h30m`, `90m`, `2h`, `45s`, or a bare number of seconds; null if unreadable or out of range. */
export function parseDuration(raw: string) {
  const value = raw.trim();
  let seconds: number;
  if (/^\d+$/.test(value)) seconds = Number(value);
  else {
    const match = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/i.exec(value.trim());
    if (!match || !value.trim() || !(match[1] || match[2] || match[3])) return null;
    seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  }
  // The API stores estimates as a 32-bit integer.
  return Number.isSafeInteger(seconds) && seconds <= 2147483647 ? seconds : null;
}

export function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Aligned columns; the last column is cut to the terminal width when known. */
export function table(headers: string[], rows: string[][], width?: number) {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)));
  return all
    .map((row) => {
      const line = row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
        .join("  ")
        .trimEnd();
      return width && line.length > width ? `${line.slice(0, Math.max(width - 1, 0))}…` : line;
    })
    .join("\n");
}

export function issueTable(issues: Issue[], width?: number) {
  return table(
    ["KEY", "STATUS", "ASSIGNEE", "DUE", "TITLE"],
    issues.map((i) => [i.key, i.status.name, i.assignee?.name ?? "", day(i.dueAt), i.title]),
    width,
  );
}

export function issueDetail(issue: Issue) {
  const facts = (pairs: [string, string | null | undefined][]) =>
    pairs
      .filter(([, value]) => value)
      .map(([label, value]) => `${label}: ${value}`)
      .join(" · ");
  const lines = [
    `${issue.key}  ${issue.title}`,
    facts([
      ["Status", issue.status.name],
      ["Priority", issue.priority?.name],
      ["Type", issue.type?.name],
    ]),
    facts([
      ["Assignee", issue.assignee && personLabel(issue.assignee)],
      ["Author", issue.author?.name],
    ]),
    facts([
      ["Parent", issue.parent?.key],
      ["Tags", issue.tags?.join(", ")],
    ]),
    facts([["Sprints", issue.sprints?.map((s) => (s.state === "closed" ? s.name : `${s.name} (${s.state})`)).join(", ")]]),
    facts([
      ["Start", day(issue.startAt)],
      ["Due", day(issue.dueAt)],
      ["Estimate", duration(issue.estimateSeconds)],
    ]),
    facts([
      ["Created", day(issue.createdAt)],
      ["Updated", minute(issue.updatedAt)],
      ["Resolved", issue.resolvedAt ? minute(issue.resolvedAt) : null],
      ["Jira", issue.jiraKey],
    ]),
    issue.url,
  ].filter(Boolean);
  const custom = Object.entries(issue.fields ?? {}).filter(([, value]) => value !== null && value !== "");
  if (custom.length)
    lines.push("", ...custom.map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`));
  if (issue.links?.length) lines.push("", "Links:", indent(linkTable(issue.links)));
  if (issue.description?.trim()) lines.push("", issue.description.trimEnd());
  return lines.join("\n");
}

/** Spectron links read as "related"; Jira links keep Jira's wording and say they live in Jira. */
const linkRow = (link: IssueLink) => [
  link.fromJira ? `${link.label ?? "related"} (Jira)` : (link.label ?? "related"),
  link.issue?.key ?? link.jira?.key ?? "",
  link.issue?.status.name ?? link.jira?.status ?? "",
  link.issue?.title ?? link.jira?.title ?? (link.jira ? "Not imported from Jira" : ""),
];

export function linkTable(links: IssueLink[], width?: number) {
  return table(["RELATION", "KEY", "STATUS", "TITLE"], links.map(linkRow), width);
}

export const personLabel = (p: Person) => (p.email ? `${p.name} <${p.email}>` : p.name);

/** Mentions read as @Name in text output; --json keeps `<@member-id>`. */
export function commentText(comment: Comment) {
  const names = new Map(comment.mentions.map((m) => [m.id, m.name]));
  const body = comment.deletedAt
    ? "(deleted)"
    : comment.body.replace(/<@([^<>\s]+)>/g, (whole, id: string) => (names.has(id) ? `@${names.get(id)}` : whole));
  const replies = comment.replyCount ? ` · ${comment.replyCount} ${comment.replyCount === 1 ? "reply" : "replies"}` : "";
  return [
    `${comment.author.name} · ${minute(comment.createdAt)} · ${comment.id}${replies}`,
    ...(body ? [indent(body)] : []),
    ...comment.attachments.map((f) => `  Attachment: ${f.filename} (${size(f.sizeBytes)}) ${f.id}`),
  ].join("\n");
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");

export function fileTable(files: StoredFile[], width?: number) {
  return table(
    ["ID", "SIZE", "ADDED", "NAME"],
    files.map((f) => [f.id, size(f.sizeBytes), day(f.createdAt), f.filename]),
    width,
  );
}

const sprintDone = (s: Sprint) => (s.issues.total ? `${s.issues.done}/${s.issues.total}` : "");
export function sprintTable(sprints: Sprint[], width?: number) {
  return table(
    ["STATE", "START", "END", "DONE", "NAME"],
    sprints.map((s) => [s.state, day(s.startAt), day(s.endAt), sprintDone(s), s.name]),
    width,
  );
}

/** One line for the outcome of a sprint command: `Week 50 · active · 2026-12-07 – 2026-12-11 · 3/7 done`. */
export function sprintLine(s: Sprint) {
  return [
    s.name,
    s.state,
    s.startAt || s.endAt ? `${day(s.startAt) || "…"} – ${day(s.endAt) || "…"}` : "",
    s.issues.total ? `${sprintDone(s)} done` : "no issues",
  ].filter(Boolean).join(" · ");
}

export function sprintDetail(s: SprintDetail) {
  const { issues, burndown } = s;
  const lines = [
    sprintLine(s),
    ...(s.goal ? [`Goal: ${s.goal}`] : []),
    ...(issues.total ? [`Issues: ${issues.done} done, ${issues.open} open${issues.cancelled ? `, ${issues.cancelled} cancelled` : ""}`] : []),
    ...(s.estimateSeconds?.total ? [`Estimate: ${duration(s.estimateSeconds.done)} of ${duration(s.estimateSeconds.total)} done`] : []),
    ...(s.completedAt ? [`Closed: ${day(s.completedAt)}`] : []),
  ];
  if (burndown?.days.length) {
    const known = burndown.days.filter((d) => d.remaining !== null);
    const peak = Math.max(burndown.startScope, ...known.map((d) => d.remaining!), 1);
    const bar = (value: number) => "█".repeat(Math.round((value / peak) * 24));
    lines.push(
      "",
      `Burndown: ${burndown.startScope} open at the start${burndown.added ? `, ${burndown.added} added later` : ""}`,
      table(
        ["DAY", "OPEN", "IDEAL", ""],
        known.map((d) => [d.date, String(d.remaining), d.ideal === null ? "" : String(d.ideal), bar(d.remaining!)]),
      ),
      ...(burndown.approximate ? ["Some completion times weren't recorded; the last update stands in for them."] : []),
    );
  }
  return lines.join("\n");
}

/** Open sprints by name with their dates; closed ones only counted, as a project can have hundreds. */
function sprintLines(sprints: NonNullable<ProjectDetail["sprints"]>) {
  if (!sprints.length) return [];
  const open = sprints.filter((s) => s.state !== "closed");
  const closed = sprints.length - open.length;
  const period = (s: (typeof sprints)[number]) => (s.startAt || s.endAt ? ` ${day(s.startAt) || "…"} – ${day(s.endAt) || "…"}` : "");
  return [
    `Sprints: ${[...open.map((s) => `${s.name} (${s.state}${period(s)})`), ...(closed ? [`${closed} closed`] : [])].join(", ")}`,
  ];
}

export function projectDetail(p: ProjectDetail) {
  const list = (label: string, items: string[]) => (items.length ? [`${label}: ${items.join(", ")}`] : []);
  return [
    `${p.key}  ${p.name}`,
    ...list(
      "Statuses",
      p.statuses.map((s) => `${s.name} (${s.category}${s.isDefault ? ", default" : ""})`),
    ),
    ...list("Priorities", p.priorities.map((x) => x.name)),
    ...list("Types", p.types.map((x) => x.name)),
    ...list("Tags", p.tags.map((x) => x.name)),
    ...sprintLines(p.sprints ?? []),
    ...list("Custom fields", p.fields.map((f) => `${f.name} (${f.type})`)),
    ...(p.members.length ? ["", "Members:", ...p.members.map((m) => `  ${personLabel(m)}  ${m.id}`)] : []),
  ].join("\n");
}
