/**
 * Release notes: one Markdown file per version in the repository's
 * `releases/` folder, read by the web app (the "What's new" dialog), the
 * GitHub release a tag creates, and later the public site. See
 * releases/README.md for the format.
 *
 * No imports on purpose: scripts/release-notes.mts runs this file under plain
 * Node (type stripping), without an install.
 */

export type ReleaseNoteItem = {
  title: string;
  /** Markdown. Image paths are relative to the releases/ folder. */
  body: string;
};

export type ReleaseNote = {
  version: string;
  /** YYYY-MM-DD */
  date: string;
  title: string;
  /** Markdown before the first item, if any. */
  summary: string;
  items: ReleaseNoteItem[];
};

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isReleaseVersion(value: string) {
  return VERSION.test(value);
}

/** Compares digit strings of any length exactly (Number rounds past 2^53). */
function compareNumbers(a: string, b: string) {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x === y ? 0 : x < y ? -1 : 1;
}

/** Orders x.y.z versions; a pre-release sorts before its release. */
export function compareVersions(a: string, b: string) {
  const left = VERSION.exec(a);
  const right = VERSION.exec(b);
  if (!left || !right) throw new Error(`Cannot compare "${a}" with "${b}".`);
  for (let index = 1; index <= 3; index += 1) {
    const difference = compareNumbers(left[index]!, right[index]!);
    if (difference) return difference;
  }
  if (left[4] === right[4]) return 0;
  if (!left[4]) return 1;
  if (!right[4]) return -1;
  // SemVer 11.4: dot-separated identifiers; numbers numerically and below text.
  const leftParts = left[4].split(".");
  const rightParts = right[4].split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const x = leftParts[index];
    const y = rightParts[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) {
      const difference = compareNumbers(x, y);
      if (difference) return difference;
      continue;
    }
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Parses one release file. `file` is its name (`0.8.0.md`), which must match
 * the version in the front matter. Throws with a readable message on anything
 * malformed: CI runs this over every file, so a typo fails the pull request
 * rather than the release.
 */
export function parseReleaseNote(file: string, text: string): ReleaseNote {
  const source = text.replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`${file}: starts without a --- front matter block.`);
  const fields = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    if (!line.trim()) continue;
    const field = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!field) throw new Error(`${file}: cannot read front matter line "${line}".`);
    fields.set(field[1]!, field[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  const version = fields.get("version") ?? "";
  const date = fields.get("date") ?? "";
  const title = fields.get("title") ?? "";
  if (!isReleaseVersion(version)) throw new Error(`${file}: version "${version}" is not like 1.2.3.`);
  if (file.replace(/^.*\//, "") !== `${version}.md`)
    throw new Error(`${file}: the file for version ${version} must be named ${version}.md.`);
  if (!DATE.test(date) || Number.isNaN(Date.parse(date)))
    throw new Error(`${file}: date "${date}" is not like 2026-12-01.`);
  if (!title) throw new Error(`${file}: title is missing.`);

  const { summary, items } = parseNoteBody(file, match[2]!, version);
  if (!items.length) throw new Error(`${file}: has no "## " items.`);
  return { version, date, title, summary, items };
}

/**
 * The items of a note: everything after the front matter, or all of
 * releases/next.md. Images must live in releases/<folder>/.
 */
function parseNoteBody(file: string, body: string, folder: string) {
  const sections = body.split(/^## +/m);
  const summary = sections.shift()!.trim();
  const items = sections.map((section) => {
    const newline = section.indexOf("\n");
    return {
      title: (newline < 0 ? section : section.slice(0, newline)).trim(),
      body: newline < 0 ? "" : section.slice(newline + 1).trim(),
    };
  });
  for (const item of items) {
    if (!item.title) throw new Error(`${file}: an item has an empty "## " title.`);
    if (!item.body) throw new Error(`${file}: item "${item.title}" has no text.`);
  }
  // Reference-style images and links ([shot]: path) would slip past the image
  // check and the GitHub rewrite below; notes use inline ![alt](path) only.
  const definition = /^ {0,3}\[[^\]]+\]:/m.exec(body);
  if (definition)
    throw new Error(`${file}: "${definition[0].trim()}" is a reference definition; write images and links inline, like ![alt](${folder}/shot.png).`);
  // An image this parser does not read (nested brackets in the alt text, say)
  // would still render, unchecked and unrewritten: refuse it.
  const unread = /!\[[^\n]{0,40}/.exec(body.replace(IMAGE, ""));
  if (unread)
    throw new Error(`${file}: cannot read the image at "${unread[0]}"; write it as ![alt](${folder}/shot.png).`);
  // Raw HTML: the app drops it (react-markdown) while GitHub shows it, and an
  // <img> there escapes the checks above. Code is left out of the check.
  const html = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i.exec(body.replace(/```[\s\S]*?```|`[^`\n]*`/g, ""));
  if (html)
    throw new Error(`${file}: "${html[0].slice(0, 40)}" is HTML, which the app does not show; use Markdown, like ![alt](${folder}/shot.png).`);
  // Exactly what the app bundles (apps/app/src/lib/release-notes.ts): one
  // folder deep, lower-case, a web image type.
  for (const image of releaseNoteImages([summary, ...items.map((item) => item.body)].join("\n")))
    if (!new RegExp(`^${folder.replaceAll(".", "\\.")}/[a-z0-9][a-z0-9._-]*\\.(png|jpe?g|webp|gif)$`).test(image))
      throw new Error(
        `${file}: image "${image}" must be releases/${folder}/<lower-case name>.png (or .jpg, .jpeg, .webp, .gif).`,
      );
  return { summary, items };
}

/**
 * releases/next.md: the notes for whatever ships next, written as work lands.
 * The same body as a release (an optional intro, `## ` items, images in
 * releases/next/) without front matter, and it may be empty. Shipping turns it
 * into releases/X.Y.Z.md; the app and GitHub never read it directly.
 */
export function parseNextNotes(file: string, text: string) {
  const source = text.replace(/\r\n?/g, "\n");
  if (source.startsWith("---\n"))
    throw new Error(`${file}: has front matter; next.md gets its version, date and title when it ships.`);
  return parseNoteBody(file, source, "next");
}

// CommonMark inline image: alt text (escapes and one level of [brackets]
// allowed), a destination, then an optional "title", 'title' or (title).
// Groups: everything before the destination, the destination, the rest.
const IMAGE =
  /(!\[(?:[^[\]\\]|\\.|\[[^[\]]*\])*\]\(\s*<?)([^)\s>]+)(>?(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^)\\]|\\.)*\)))?\s*\))/g;

/** Relative image paths in Markdown; absolute URLs are not release images. */
export function releaseNoteImages(markdown: string) {
  return [...markdown.matchAll(IMAGE)]
    .map((match) => match[2]!.replace(/^\.\//, ""))
    .filter((path) => !/^[a-z][a-z0-9+.-]*:|^\//i.test(path));
}

/** Rewrites relative image destinations with `resolve`; alt text and titles stay as written. */
export function resolveReleaseNoteImages(markdown: string, resolve: (path: string) => string) {
  return markdown.replace(IMAGE, (whole, before: string, path: string, after: string) => {
    const relative = path.replace(/^\.\//, "");
    if (/^[a-z][a-z0-9+.-]*:|^\//i.test(relative)) return whole;
    return `${before}${resolve(relative)}${after}`;
  });
}

/** The Markdown a GitHub release (or any other page) shows for a note. */
export function releaseNoteMarkdown(note: ReleaseNote, resolveImage: (path: string) => string) {
  const parts = [
    note.summary,
    ...note.items.map((item) => `## ${item.title}\n\n${item.body}`),
  ].filter(Boolean);
  return `${resolveReleaseNoteImages(parts.join("\n\n"), resolveImage)}\n`;
}

/**
 * Which notes the "What's new" dialog opens with on load, newest first.
 * `seen` is the version the user last closed the dialog at (null on a browser
 * that never has); `current` the running build's version. A browser with no
 * record shows only the latest release, and not to someone who signed up on a
 * later day: a new member is not greeted with history. Notes carry a date, not
 * a deploy time, so a same-day signup sees it; erring that way costs one
 * dialog, the other way hides a release from people who were already here.
 */
export function unseenReleaseNotes(
  notes: ReleaseNote[],
  { current, seen, signedUpAt }: { current: string; seen: string | null; signedUpAt?: Date | string | null | undefined },
) {
  const released = notes
    .filter((note) => compareVersions(note.version, current) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  if (seen && isReleaseVersion(seen))
    return released.filter((note) => compareVersions(note.version, seen) > 0);
  const latest = released[0];
  if (!latest) return [];
  const joined = signedUpAt ? new Date(signedUpAt) : null;
  if (joined && !Number.isNaN(joined.getTime()) && joined.toISOString().slice(0, 10) > latest.date) return [];
  return [latest];
}
