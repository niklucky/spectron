import { fromMarkdown } from "mdast-util-from-markdown";
import type { CommentBody, IssueTrigger } from "@spectron/shared";
import { webhookSpecVersion, type WebhookEventType } from "./config";
import { webhookId } from "./signature";

export type WebhookPerson = { id: string; handle: string | null };
export type WebhookMention = WebhookPerson & { type: "user" };
export type WebhookActor = { type: "user" | "bot" | "system"; id: string | null; handle?: string | null; display_name?: string | null };
type WebhookSubject = { type: "issue" | "comment" | "sprint" | "webhook_endpoint"; id: string; key?: string; title?: string; url?: string };
type Project = { id: string; key: string; name: string };
type Reason = "mentioned" | "assigned" | "unassigned" | "reporter" | "author_of_parent";
export type WebhookRelevance = {
  user_ids: string[];
  reasons: Record<string, Reason[]>;
  priority: string | null;
  priority_rank: number | null;
};
export type WebhookDraft = {
  type: WebhookEventType;
  actor: WebhookActor;
  subject: WebhookSubject;
  context?: { project: Project; issue?: { id: string; key: string; title: string } };
  mentions: WebhookMention[];
  relevance: WebhookRelevance;
  data: Record<string, unknown>;
  links: { html: string; api?: string };
};
export type WebhookEnvelope = WebhookDraft & {
  id: string;
  created_at: string;
  correlation_id: string;
  sequence: number;
  spec_version: typeof webhookSpecVersion;
  source: "spectron";
  source_instance: string;
  truncated?: true;
};

export function buildWebhookEnvelope(
  draft: WebhookDraft,
  appURL: string,
  created: Date,
  correlationId: string,
  sequence: number,
): WebhookEnvelope {
  return {
    id: webhookId("evt", created.getTime()),
    type: draft.type,
    spec_version: webhookSpecVersion,
    created_at: created.toISOString(),
    source: "spectron",
    source_instance: new URL(appURL).host,
    correlation_id: correlationId,
    sequence,
    actor: draft.actor,
    subject: draft.subject,
    ...(draft.context && { context: draft.context }),
    mentions: draft.mentions,
    relevance: draft.relevance,
    data: draft.data,
    links: draft.links,
  };
}

export const priorityRanks = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 } as const;
export type WebhookPriority = keyof typeof priorityRanks;
const priorityNames = ["none", "low", "medium", "high", "urgent"] as const;
const priorityAliases = new Map([["lowest", "low"], ["normal", "medium"], ["highest", "high"], ["critical", "urgent"]]);
export function webhookPriority(option?: { name: string; icon: string | null } | null) {
  if (!option) return { priority: "none", priority_rank: 0 };
  const icon = /^bars-([0-4])$/.exec(option.icon ?? "")?.[1];
  if (icon !== undefined) return { priority: priorityNames[Number(icon)]!, priority_rank: Number(icon) };
  const name = option.name.trim().toLowerCase();
  const normalized = priorityAliases.get(name) ?? name;
  const rank = Object.hasOwn(priorityRanks, normalized) ? priorityRanks[normalized as WebhookPriority] : 0;
  return { priority: normalized, priority_rank: rank };
}

export const statusCategory = {
  opened: "open", in_progress: "started", blocked: "started", cancelled: "closed", finished: "closed",
} satisfies Record<IssueTrigger, string>;

export function webhookRelevance(
  mentions: WebhookMention[],
  priority: { priority: string; priority_rank: number } | null,
  assignee?: WebhookPerson | null,
  reporter?: WebhookPerson | null,
  removed?: WebhookPerson | null,
  comment = false,
): WebhookRelevance {
  const reasons = new Map<string, Reason[]>();
  const add = (person: WebhookPerson | null | undefined, reason: Reason) => {
    if (person) reasons.set(person.id, [...(reasons.get(person.id) ?? []), reason]);
  };
  for (const mention of mentions) add(mention, "mentioned");
  add(assignee, "assigned");
  add(removed, "unassigned");
  add(reporter, "reporter");
  if (comment) add(reporter, "author_of_parent");
  return {
    user_ids: [...reasons.keys()],
    reasons: Object.fromEntries(reasons),
    priority: priority?.priority ?? null,
    priority_rank: priority?.priority_rank ?? null,
  };
}

const plainHandle = /^[a-zA-Z0-9_.-]+$/;
export function webhookPeople(members: { id: string; name: string }[]) {
  const byId = new Map<string, WebhookPerson>();
  const byName = new Map<string, WebhookPerson | null>();
  for (const member of members) {
    const handle = plainHandle.test(member.name) ? member.name : null;
    const person = { id: member.id, handle };
    byId.set(member.id, person);
    if (!handle) continue;
    const key = handle.toLowerCase();
    const previous = byName.get(key);
    if (previous !== undefined) {
      if (previous) previous.handle = null;
      person.handle = null;
    }
    byName.set(key, previous === undefined ? person : null);
  }
  return { byId, byName };
}

export const webhookCommentBody = (body: CommentBody) =>
  body.map(node => node.type === "mention" ? "<@" + node.userId + ">" : node.text).join("");

type MentionMatch = { person: WebhookMention; index: number; length: number };
export function extractWebhookMentions(text: string, people: ReturnType<typeof webhookPeople>): Map<string, MentionMatch> {
  const found = new Map<string, MentionMatch>();
  if (!text.includes("@")) return found;

  // Use Markdown's own block/span parsing (including indented and nested
  // code), retaining source offsets for excerpts and escape handling.
  const ignored: { start: number; end: number }[] = [];
  type MarkdownNode = {
    type: string;
    position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } } | undefined;
    children?: MarkdownNode[] | undefined;
  };
  const nodes: MarkdownNode[] = [fromMarkdown(text)];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ignored.push({ start, end });
    } else if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) nodes.push(node.children[i]!);
    }
  }
  let rangeIndex = 0;
  const pattern = /(?<!\\)<@([a-zA-Z0-9_.-]+)>|(?<![\p{L}\p{N}_.%+@\\-])@([a-zA-Z0-9_.-]+)/gu;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    while (ignored[rangeIndex] && ignored[rangeIndex]!.end <= index) rangeIndex++;
    if (ignored[rangeIndex] && ignored[rangeIndex]!.start < index + match[0].length) continue;
    const name = match[2];
    const person = name
      ? people.byId.get(name) ?? people.byName.get(name.toLowerCase()) ?? people.byName.get(name.replace(/\.+$/, "").toLowerCase())
      : people.byId.get(match[1]!);
    if (person && !found.has(person.id)) {
      found.set(person.id, { person: { type: "user", ...person }, index, length: match[0].length });
    }
  }
  return found;
}

export function webhookExcerpt(text: string, { index, length }: MentionMatch) {
  const size = 278;
  let start = Math.max(0, Math.min(index - Math.floor((size - length) / 2), text.length - size));
  let end = Math.min(start + size, text.length);
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++;
  if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

export function limitUtf8(value: string, limit: number) {
  const bytes = Buffer.from(value);
  if (bytes.length <= limit) return value;
  let end = limit;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

const maxPayload = 256 * 1024;
export function serializeWebhook(envelope: WebhookEnvelope) {
  let payload = JSON.stringify(envelope);
  if (Buffer.byteLength(payload) <= maxPayload) return payload;

  // The event snapshot is owned by the emitter. Clone before truncating so
  // sibling events using the same snapshot are never affected.
  const compact = structuredClone(envelope);
  for (const key of ["issue", "comment"]) {
    const snapshot = compact.data[key] as Record<string, unknown> | undefined;
    if (!snapshot) continue;
    const field = key === "issue" ? "description" : "body";
    const text = snapshot[field];
    if (typeof text === "string" && Buffer.byteLength(text) > 8192) {
      snapshot[field] = limitUtf8(text, 8192);
      snapshot.truncated = true;
    }
  }
  payload = JSON.stringify(compact);
  if (Buffer.byteLength(payload) <= maxPayload) return payload;

  const ids = (value: unknown) =>
    value && typeof value === "object" && "id" in value ? { id: value.id } : value;
  compact.data = Object.fromEntries(Object.entries(compact.data).flatMap(([key, value]) => {
    if (value && typeof value === "object" && "id" in value) return [[key, ids(value)]];
    if (Array.isArray(value)) return [[key, value.map(ids)]];
    return key === "endpoint_id" ? [[key, value]] : [];
  }));
  compact.data.truncated = true;
  payload = JSON.stringify(compact);
  if (Buffer.byteLength(payload) <= maxPayload) return payload;

  // A very large set of mentions can fill even the reduced envelope.
  // Keep the filters' original relevance, but bound what goes on the wire.
  compact.truncated = true;
  const keep = new Set(compact.relevance.user_ids.slice(0, 100));
  compact.mentions = compact.mentions.filter(mention => keep.has(mention.id));
  compact.relevance.user_ids = [...keep];
  compact.relevance.reasons = Object.fromEntries(
    Object.entries(compact.relevance.reasons).filter(([id]) => keep.has(id)),
  );
  return JSON.stringify(compact);
}

export function matchesWebhook(
  endpoint: {
    eventTypes: string[];
    filterProjectIds: string[] | null;
    filterMinPriorityRank: number | null;
    filterUserId: string | null;
    filterMode: "all" | "any";
  },
  envelope: WebhookDraft,
) {
  if (!endpoint.eventTypes.some(type => type === "*" || type === envelope.type ||
    (type.endsWith(".*") && envelope.type.startsWith(type.slice(0, -1))))) return false;
  if (endpoint.filterProjectIds && !endpoint.filterProjectIds.includes(envelope.context?.project.id ?? "")) return false;
  const set: boolean[] = [];
  if (endpoint.filterMinPriorityRank !== null) {
    const rank = envelope.relevance.priority_rank;
    set.push(rank === null || rank >= endpoint.filterMinPriorityRank);
  }
  if (endpoint.filterUserId !== null) set.push(envelope.relevance.user_ids.includes(endpoint.filterUserId));
  return !set.length || (endpoint.filterMode === "any" ? set.some(Boolean) : set.every(Boolean));
}
