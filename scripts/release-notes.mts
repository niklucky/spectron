// Prints the GitHub release body for a version from releases/<version>.md,
// with screenshot paths turned into raw.githubusercontent.com URLs pinned to
// the tag, so the release keeps its images whatever happens to main.
//
//   node scripts/release-notes.mts 0.8.0 owner/repo > notes.md
//   node scripts/release-notes.mts 0.8.0 --title       (the release's title)
//
// Exits 3 when the version has no notes file (release.yml then falls back to
// GitHub's generated notes). Plain Node, no install: see the note at the top
// of packages/shared/src/release-notes.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseNote, releaseNoteImages, releaseNoteMarkdown } from "../packages/shared/src/release-notes.ts";

const [version, repository] = process.argv.slice(2);
if (!version || !repository) {
  console.error("Usage: node scripts/release-notes.mts <version> <owner/repo | --title>");
  process.exit(2);
}
const releases = fileURLToPath(new URL("../releases/", import.meta.url));
const file = join(releases, `${version}.md`);
if (!existsSync(file)) {
  console.error(`No release notes for ${version} (releases/${version}.md).`);
  process.exit(3);
}
const note = parseReleaseNote(`${version}.md`, readFileSync(file, "utf8"));
if (repository === "--title") {
  process.stdout.write(`${note.title}\n`);
  process.exit(0);
}
for (const image of releaseNoteImages([note.summary, ...note.items.map((item) => item.body)].join("\n")))
  if (!existsSync(join(releases, image))) {
    console.error(`releases/${image} is missing.`);
    process.exit(1);
  }
process.stdout.write(
  releaseNoteMarkdown(
    note,
    (path) => `https://raw.githubusercontent.com/${repository}/v${version}/releases/${path.split("/").map(encodeURIComponent).join("/")}`,
  ),
);
