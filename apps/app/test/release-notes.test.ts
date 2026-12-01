import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  parseNextNotes,
  parseReleaseNote,
  releaseNoteImages,
  releaseNoteMarkdown,
  unseenReleaseNotes,
  type ReleaseNote,
} from "../../../packages/shared/src/release-notes";

const releases = fileURLToPath(new URL("../../../releases/", import.meta.url));

test("every file in releases/ is a valid note with its images", () => {
  const files = readdirSync(releases).filter((file) => file.endsWith(".md") && file !== "README.md");
  for (const file of files) {
    const note =
      file === "next.md"
        ? parseNextNotes(file, readFileSync(join(releases, file), "utf8"))
        : parseReleaseNote(file, readFileSync(join(releases, file), "utf8"));
    for (const image of releaseNoteImages([note.summary, ...note.items.map((item) => item.body)].join("\n")))
      assert.ok(existsSync(join(releases, image)), `${file}: releases/${image} is missing`);
  }
  // Nothing but notes and their version folders.
  for (const entry of readdirSync(releases, { withFileTypes: true }))
    if (entry.isDirectory())
      assert.ok(files.includes(`${entry.name}.md`), `releases/${entry.name}/ has no ${entry.name}.md`);
});

const note = (version: string, date = "2026-12-01"): ReleaseNote => ({
  version,
  date,
  title: version,
  summary: "",
  items: [{ title: "Item", body: "Text" }],
});

test("a note splits into items at level-two headings", () => {
  const parsed = parseReleaseNote(
    "1.2.0.md",
    `---\nversion: 1.2.0\ndate: 2026-12-01\ntitle: "Big one"\n---\n\nIntro.\n\n## First\n\nBody one.\n\n![Shot](1.2.0/shot.png)\n\n## Second\n\n- a\n- b\n`,
  );
  assert.equal(parsed.title, "Big one");
  assert.equal(parsed.summary, "Intro.");
  assert.deepEqual(parsed.items.map((item) => item.title), ["First", "Second"]);
  assert.equal(parsed.items[1]!.body, "- a\n- b");
  assert.deepEqual(releaseNoteImages(parsed.items[0]!.body), ["1.2.0/shot.png"]);
  assert.match(releaseNoteMarkdown(parsed, (path) => `https://x/${path}`), /!\[Shot\]\(https:\/\/x\/1\.2\.0\/shot\.png\)/);
  // Every CommonMark title form is still an image to check and rewrite.
  for (const title of [`"Picker"`, `'Picker'`, `(Picker)`, `"The \\"Parent\\" field"`, `'It\\'s here'`, `(a \\) b)`]) {
    const markdown = `![Shot](1.2.0/picker.png ${title})`;
    assert.deepEqual(releaseNoteImages(markdown), ["1.2.0/picker.png"]);
    assert.equal(
      releaseNoteMarkdown({ ...parsed, summary: "", items: [{ title: "A", body: markdown }] }, (path) => `https://x/${path}`),
      `## A\n\n![Shot](https://x/1.2.0/picker.png ${title})\n`,
    );
  }
  // Brackets in the alt text, and alt text that repeats the path.
  assert.deepEqual(releaseNoteImages("![Parent picker [beta]](1.2.0/shot.png)"), ["1.2.0/shot.png"]);
  assert.equal(
    releaseNoteMarkdown(
      { ...parsed, summary: "", items: [{ title: "A", body: "![Shot: 1.2.0/shot.png](1.2.0/shot.png)" }] },
      (path) => `https://x/${path}`,
    ),
    "## A\n\n![Shot: 1.2.0/shot.png](https://x/1.2.0/shot.png)\n",
  );
});

test("malformed notes are refused with the file name", () => {
  const head = "---\nversion: 1.2.0\ndate: 2026-12-01\ntitle: T\n---\n";
  assert.throws(() => parseReleaseNote("1.2.0.md", "## No front matter\n\nx"), /1\.2\.0\.md: starts without/);
  assert.throws(() => parseReleaseNote("1.3.0.md", `${head}## A\n\nx`), /must be named 1\.2\.0\.md/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}Only an intro.`), /no "## " items/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## Empty\n`), /has no text/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n![x](other/x.png)`), /must be releases\/1\.2\.0\//);
  assert.throws(() => parseReleaseNote("1.2.0.md", head.replace("2026-12-01", "Dec 1") + "## A\n\nx"), /date/);
  // Only what the app bundles: one folder deep, lower-case, a web image type.
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n![x](1.2.0/screens/x.png)`), /lower-case name/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n![x](1.2.0/Picker.PNG)`), /lower-case name/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n![x](1.2.0/x.svg)`), /lower-case name/);
  assert.equal(parseReleaseNote("1.2.0.md", `${head}## A\n\n![x](./1.2.0/shot-2.webp)`).items.length, 1);
  // An image the parser cannot read would render unchecked.
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n![a [b [c]]](1.2.0/x.png)`), /cannot read the image/);
  // Raw HTML shows on GitHub but not in the app; autolinks and code are fine.
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\n<img src="1.2.0/x.png">`), /is HTML/);
  assert.throws(() => parseReleaseNote("1.2.0.md", `${head}## A\n\nLine<br/>break`), /is HTML/);
  assert.equal(parseReleaseNote("1.2.0.md", `${head}## A\n\nSee <https://spectron.dev> and \`<Dialog>\`.`).items.length, 1);
  // Reference-style images would bypass the check and the GitHub rewrite.
  assert.throws(
    () => parseReleaseNote("1.2.0.md", `${head}## A\n\n![Picker][shot]\n\n[shot]: 1.2.0/screens/picker.png`),
    /reference definition/,
  );
});

test("next.md is a body without front matter, and may be empty", () => {
  assert.deepEqual(parseNextNotes("next.md", ""), { summary: "", items: [] });
  const next = parseNextNotes("next.md", "## Picker\n\nSearch it.\n\n![Picker](next/picker.png)\n");
  assert.deepEqual(next.items.map((item) => item.title), ["Picker"]);
  assert.throws(() => parseNextNotes("next.md", "## A\n\n![x](0.9.0/x.png)"), /must be releases\/next\//);
  assert.throws(() => parseNextNotes("next.md", "---\nversion: 0.9.0\n---\n## A\n\nx"), /front matter/);
});

test("versions order numerically, pre-releases first", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  // SemVer 11.4: numeric identifiers compare as numbers and sort below text.
  assert.equal(compareVersions("1.0.0-rc.10", "1.0.0-rc.2"), 1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0-rc.1.1"), -1);
  assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  // Past 2^53, where Number would round both to the same value.
  assert.equal(compareVersions("1.0.0-rc.9007199254740993", "1.0.0-rc.9007199254740992"), 1);
  assert.equal(compareVersions("9007199254740993.0.0", "9007199254740992.0.0"), 1);
});

test("what's new shows releases after the last one seen, up to the running one", () => {
  const notes = [note("0.8.0"), note("0.9.0"), note("0.10.0"), note("0.11.0")];
  const versions = (list: ReleaseNote[]) => list.map((item) => item.version);
  assert.deepEqual(versions(unseenReleaseNotes(notes, { current: "0.10.0", seen: "0.8.0" })), ["0.10.0", "0.9.0"]);
  assert.deepEqual(versions(unseenReleaseNotes(notes, { current: "0.10.0", seen: "0.10.0" })), []);
  // A patch without notes counts as seen up to it.
  assert.deepEqual(versions(unseenReleaseNotes(notes, { current: "0.10.1", seen: "0.9.0" })), ["0.10.0"]);
  // Rolled back below what was seen.
  assert.deepEqual(versions(unseenReleaseNotes(notes, { current: "0.9.0", seen: "0.10.0" })), []);
});

test("a browser with no record shows only the latest release, and not to new members", () => {
  const notes = [note("0.8.0", "2026-11-01"), note("0.9.0", "2026-12-01")];
  const versions = (list: ReleaseNote[]) => list.map((item) => item.version);
  assert.deepEqual(versions(unseenReleaseNotes(notes, { current: "0.9.0", seen: null })), ["0.9.0"]);
  assert.deepEqual(
    versions(unseenReleaseNotes(notes, { current: "0.9.0", seen: null, signedUpAt: "2026-10-15T10:00:00Z" })),
    ["0.9.0"],
  );
  assert.deepEqual(
    versions(unseenReleaseNotes(notes, { current: "0.9.0", seen: null, signedUpAt: "2026-12-03T10:00:00Z" })),
    [],
  );
  // Release day itself: the note has a date, not a deploy time, so show it.
  assert.deepEqual(
    versions(unseenReleaseNotes(notes, { current: "0.9.0", seen: null, signedUpAt: "2026-12-01T08:00:00Z" })),
    ["0.9.0"],
  );
});
