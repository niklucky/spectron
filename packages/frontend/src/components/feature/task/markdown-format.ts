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

export function formatMarkdown(text: string, start: number, end: number, format: Format, mentions: MentionRange[] = []) {
  if (format === "bold" || format === "italic") {
    const marker = format === "bold" ? "**" : "*";
    const length = marker.length;
    // Keep whitespace outside emphasis so the result renders as Markdown.
    const selected = text.slice(start, end);
    if (selected.trim()) {
      start += selected.length - selected.trimStart().length;
      end -= selected.length - selected.trimEnd().length;
    }
    function marked(index: number, direction: 1 | -1) {
      let count = 0;
      while (text[index] === "*") {
        count++;
        index += direction;
      }
      return length === 2 ? count >= 2 : count % 2 === 1;
    }
    // A user may select the markers too, for example with Select All.
    const outside = marked(start - 1, -1) && marked(end, 1);
    const inside = end - start >= 2 * length && marked(start, 1) && marked(end - 1, -1);
    if (outside || inside) {
      if (!outside) {
        start += length;
        end -= length;
      }
      return apply(text, [
        { from: start - length, to: start, insert: "" },
        { from: end, to: end + length, insert: "" },
      ], start - length, end - length, mentions);
    }
    return apply(text, [
      { from: start, to: start, insert: marker },
      { from: end, to: end, insert: marker },
    ], start + length, end + length, mentions);
  }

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
