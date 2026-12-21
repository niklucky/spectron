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

const listPrefix = /^([ \t]*)(?:(\d{1,9}[.)]|[-+*])[ \t]+)?/;

function emphasis(text: string, start: number, end: number, marker: string, mentions: MentionRange[]) {
  const size = marker.length;
  const edits: Edit[] = [];
  let selectionStart = start, selectionEnd = end, delta = 0;
  let offset = start;
  const lines = text.slice(start, end).split("\n");
  for (const line of lines) {
    // Emphasis cannot cross blocks. Leave whitespace and list markers outside.
    const lineStart = offset;
    offset += line.length + 1;
    const prefix = lineStart === 0 || text[lineStart - 1] === "\n" ? listPrefix.exec(line)![0] : "";
    const content = line.slice(prefix.length);
    if (!content.trim() && start !== end) continue;
    let left = lineStart + prefix.length + content.length - content.trimStart().length;
    let right = lineStart + prefix.length + content.trimEnd().length;
    const marked = (index: number, step: 1 | -1) => {
      let count = 0;
      while (text[index] === "*") {
        count++;
        index += step;
      }
      return size === 2 ? count >= 2 : count % 2 === 1;
    };
    const outside = marked(left - 1, -1) && marked(right, 1);
    const inside = right - left >= 2 * size && marked(left, 1) && marked(right - 1, -1);
    if (inside && !outside) {
      left += size;
      right -= size;
    }
    const unwrap = outside || inside;
    const shift = unwrap ? -size : size;
    if (unwrap) {
      // Separate spans such as "**a** and **b**" aren't one outer pair.
      // Join them by formatting the gap instead of stripping the ends.
      const body = text.slice(left, right);
      const inner = [...body.matchAll(/\*+/g)].filter(run => run[0] === marker);
      // Be conservative around code, escaped characters, links and literal
      // multiplication signs. Only remove a clear closing/opening sequence.
      const separate = inner.length > 0 && inner.length % 2 === 0 && !/[`\\[\]]/.test(body) &&
        inner.every(({ index }, i) => i % 2 === 0
          ? /\S/.test(body[index - 1] ?? "") && /[\s.,;:!?]/.test(body[index + size] ?? "")
          : /[\s.,;:!?]/.test(body[index - 1] ?? "") && /\S/.test(body[index + size] ?? ""));
      if (separate) {
        for (const run of inner) {
          const from = left + run.index;
          edits.push({ from, to: from + size, insert: "" });
          delta -= size;
        }
        selectionEnd = end + delta;
        continue;
      }
      edits.push({ from: left - size, to: left, insert: "" }, { from: right, to: right + size, insert: "" });
    } else {
      edits.push({ from: left, to: left, insert: marker }, { from: right, to: right, insert: marker });
    }
    if (lineStart === start) selectionStart = left + shift;
    selectionEnd = right + delta + shift;
    delta += 2 * shift;
  }
  // Include all delimiters when reselecting several lines, so toggling
  // again sees both markers on the first and last lines too.
  if (lines.length > 1) return apply(text, edits, start, end + delta, mentions);
  return apply(text, edits, selectionStart, selectionEnd, mentions);
}

export function formatMarkdown(text: string, start: number, end: number, format: Format, mentions: MentionRange[] = []) {
  if (format === "bold" || format === "italic")
    return emphasis(text, start, end, format === "bold" ? "**" : "*", mentions);

  const first = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const last = text.indexOf("\n", end > start ? end - 1 : end);
  const lines = text.slice(first, last < 0 ? text.length : last).split("\n");
  const prefixes = lines.map(line => listPrefix.exec(line)!);
  const numbered = format === "numbers";
  const remove = prefixes.every(([, , marker]) => marker && /^\d/.test(marker) === numbered);
  let offset = first;
  const edits = prefixes.map(([prefix, indent], index) => {
    const insert = remove ? "" : numbered ? `${index + 1}. ` : "- ";
    const edit = { from: offset + indent!.length, to: offset + prefix.length, insert };
    offset += lines[index]!.length + 1;
    return edit;
  });
  const position = (pos: number) => edits.reduce((result, edit) =>
    pos < edit.from ? result : result + edit.insert.length - (Math.min(pos, edit.to) - edit.from), pos);
  return apply(text, edits, position(start), position(end), mentions);
}

/** Continue the current item on a newline, or leave the list on an empty item. */
export function continueList(text: string, caret: number, mentions: MentionRange[] = []) {
  if (!caret) return null;
  const start = text.lastIndexOf("\n", caret - 1) + 1;
  const line = text.slice(start, caret);
  const [prefix, indent, marker] = listPrefix.exec(line)!;
  if (!marker) return null;
  if (line === prefix && (!text[caret] || text[caret] === "\n"))
    return apply(text, [{ from: start, to: caret, insert: "" }], start, start, mentions);
  const next = marker.replace(/^\d+/, number => String(Number(number) + 1));
  const insert = `\n${indent}${next} `;
  return apply(text, [{ from: caret, to: caret, insert }], caret + insert.length, caret + insert.length, mentions);
}
