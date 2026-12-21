import { fromMarkdown } from "mdast-util-from-markdown";
import type { MentionRange } from "@spectron/shared";

export type Format = "bold" | "italic" | "bullets" | "numbers";
type Edit = { from: number; to: number; insert: string };

// Formatting changes delimiters, not the words between them. Treating a whole
// selection as one replacement would turn every mention in it into plain text.
function apply(text: string, edits: Edit[], start: number, end: number, mentions: MentionRange[]) {
  let offset = 0;
  const parts: string[] = [];
  for (const edit of edits) {
    parts.push(text.slice(offset, edit.from), edit.insert);
    offset = edit.to;
  }
  parts.push(text.slice(offset));
  const next = parts.join("");
  const shifted = mentions.flatMap(mention => {
    let delta = 0;
    for (const edit of edits) {
      if (edit.from >= mention.end) break;
      if (edit.to > mention.start) return [];
      delta += edit.insert.length - (edit.to - edit.from);
    }
    return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
  });
  return { text: next, start, end, mentions: shifted };
}

const listPrefix = /^([ \t]*)(?:(\d{1,9}[.)]|[-+*])[ \t]+(\[[ xX]\](?:[ \t]+|$))?)?/;

// Keep quotes, list markers, task boxes and headings outside emphasis.
const blockPrefix = /^[ \t]*(?:>[ \t]*)*(?:(?:\d{1,9}[.)]|[-+*])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}[ \t]+)?/;

type EmphasisLine = { action: "wrap" | "unwrap" | "join"; edits: Edit[] };

function emphasisLine(text: string, left: number, right: number, marker: string): EmphasisLine | null {
  const size = marker.length;
  const marked = (index: number, step: 1 | -1) => {
    let count = 0;
    while (text[index] === "*") {
      count++;
      index += step;
    }
    return size === 2 ? count >= 2 : count % 2 === 1;
  };
  // The selection may include the markers, or just the text between them.
  if (marked(left - 1, -1) && marked(right, 1)) {
    left -= size;
    right += size;
  }

  const insert = (from: number): Edit => ({ from, to: from, insert: marker });
  const wrap: EmphasisLine = { action: "wrap", edits: [insert(left), insert(right)] };
  const remove = (from: number): Edit => ({ from, to: from + size, insert: "" });
  const unwrap: EmphasisLine = { action: "unwrap", edits: [remove(left), remove(right - size)] };
  const source = text.slice(left, right);
  const wrapped = source.length >= 2 * size && marked(left, 1) && marked(right - 1, -1);
  if (wrapped && source.length === 2 * size) return unwrap; // Empty pair at the caret.

  // Ask the Markdown parser which markers actually pair. In particular,
  // stars in code, escapes and link destinations must never be removed.
  // Avoid parsing each line of a long list when no other pairs are possible.
  if (wrapped && !/[*\\]/.test(source.slice(size, -size))) return unwrap;
  if (!wrapped && !source.includes(marker) && !source.includes("_".repeat(size))) return wrap;
  const block = fromMarkdown(source).children[0];
  if (block?.type !== "paragraph") return wrapped ? null : wrap;
  const kind = size === 2 ? "strong" : "emphasis";
  const nodes = block.children;
  const first = nodes[0];
  const last = nodes.at(-1);
  if (first?.position?.start.offset !== 0 || last?.position?.end.offset !== source.length) return null;
  if (nodes.length === 1) {
    if (first.type === kind) return unwrap;
    // Triple stars parse as emphasis around strong text.
    if (wrapped && first.type === "emphasis" && first.children.length === 1 && first.children[0]?.type === kind) return unwrap;
    return wrapped ? null : wrap;
  }
  // Extend existing spans to cover plain text at either end as well as
  // between spans. Keep code, links and the other emphasis style intact.
  if (!nodes.some(node => node.type === kind)) return wrapped ? null : wrap;
  const edits: Edit[] = [];
  if (first.type !== kind) edits.push(insert(left));
  for (const node of nodes) {
    if (node.type !== kind) continue;
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return null;
    edits.push({ ...remove(left + start), insert: node === first ? marker : "" });
    edits.push({ ...remove(left + end - size), insert: node === last ? marker : "" });
  }
  if (last.type !== kind) edits.push(insert(right));
  return { action: "join", edits };
}

function emphasis(text: string, start: number, end: number, marker: string, mentions: MentionRange[]) {
  const lines = text.slice(start, end).split("\n");
  const changes: EmphasisLine[] = [];
  let offset = start;
  for (const line of lines) {
    const lineStart = offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
    const prefix = blockPrefix.exec(text.slice(lineStart, offset + line.length))![0];
    const skip = Math.max(0, lineStart + prefix.length - offset);
    const content = line.slice(skip);
    if (content.trim() || start === end) {
      const left = offset + line.length - content.trimStart().length;
      const right = offset + skip + content.trimEnd().length;
      const change = emphasisLine(text, left, right, marker);
      if (change) changes.push(change);
    }
    offset += line.length + 1;
  }

  // With a mixed selection, format the remaining lines. A second press
  // removes the formatting from all lines together.
  const unwrap = changes.every(change => change.action === "unwrap");
  const edits = changes.flatMap(change => (unwrap || change.action !== "unwrap") ? change.edits : []);
  if (lines.length === 1 && edits.length && changes[0]?.action !== "join") {
    const first = edits[0]!, last = edits[1]!;
    return apply(text, edits, first.from + first.insert.length, last.from + first.insert.length - (first.to - first.from), mentions);
  }
  const delta = edits.reduce((sum, edit) => sum + edit.insert.length - (edit.to - edit.from), 0);
  return apply(text, edits, start, end + delta, mentions);
}

export function formatMarkdown(text: string, start: number, end: number, format: Format, mentions: MentionRange[] = []) {
  if (format === "bold" || format === "italic")
    return emphasis(text, start, end, format === "bold" ? "**" : "*", mentions);

  const first = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const last = text.indexOf("\n", end > start ? end - 1 : end);
  const lines = text.slice(first, last < 0 ? text.length : last).split("\n");
  const prefixes = lines.map(line => listPrefix.exec(line)!);
  const numbered = format === "numbers";
  // Task items keep their original marker and checked state.
  const remove = prefixes.every(([, , marker, box]) => box || (marker && /^\d/.test(marker) === numbered));
  let offset = first;
  const edits: Edit[] = [];
  for (const [index, [prefix, indent, , box]] of prefixes.entries()) {
    if (!box) {
      const insert = remove ? "" : numbered ? `${edits.length + 1}. ` : "- ";
      edits.push({ from: offset + indent!.length, to: offset + prefix.length, insert });
    }
    offset += lines[index]!.length + 1;
  }
  const position = (pos: number) => edits.reduce((result, edit) =>
    pos < edit.from ? result : result + edit.insert.length - (Math.min(pos, edit.to) - edit.from), pos);
  return apply(text, edits, position(start), position(end), mentions);
}

/** Continue the current item on a newline, or leave the list on an empty item. */
export function continueList(text: string, caret: number, mentions: MentionRange[] = []) {
  if (!caret) return null;
  const start = text.lastIndexOf("\n", caret - 1) + 1;
  const line = text.slice(start, caret);
  const [prefix, indent, marker, box] = listPrefix.exec(line)!;
  if (!marker) return null;
  if (line === prefix && (!text[caret] || text[caret] === "\n"))
    return apply(text, [{ from: start, to: caret, insert: "" }], start, start, mentions);
  const next = marker.replace(/^\d+/, number => String(Number(number) + 1));
  const insert = `\n${indent}${next} ${box ? "[ ] " : ""}`;
  return apply(text, [{ from: caret, to: caret, insert }], caret + insert.length, caret + insert.length, mentions);
}
