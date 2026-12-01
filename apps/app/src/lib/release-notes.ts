import {
  compareVersions,
  parseReleaseNote,
  type ReleaseNote,
} from "@spectron/shared";

declare const __SPECTRON_VERSION__: string;
declare const __SPECTRON_LOCAL_BUILD__: boolean;

/** The release this bundle was built as: 0.0.0-dev outside a tagged build. */
export const appVersion = __SPECTRON_VERSION__;
/** Built without SPECTRON_VERSION (vite dev, a local build); a tagged -dev prerelease is not one. */
export const isLocalBuild = __SPECTRON_LOCAL_BUILD__;

// Every note and screenshot in releases/ is part of the bundle: a few KB of
// text, and the images are fingerprinted into /assets like any other import.
// The image glob matches exactly what parseReleaseNote accepts. next.md and
// its images are not released yet (releases/README.md), so they stay out.
const files = import.meta.glob<string>(["../../../../releases/*.md", "!../../../../releases/next.md", "!../../../../releases/README.md"], {
  eager: true,
  query: "?raw",
  import: "default",
});
const images = import.meta.glob<string>(
  ["../../../../releases/*/*.{png,jpg,jpeg,webp,gif}", "!../../../../releases/next/**"],
  { eager: true, query: "?url", import: "default" },
);

/** All release notes, newest first. A malformed file fails the build's tests, not here. */
export const releaseNotes: ReleaseNote[] = Object.entries(files)
  .map(([path, text]) => parseReleaseNote(path.replace(/^.*\//, ""), text))
  .sort((a, b) => compareVersions(b.version, a.version));

/** The URL a release note's relative image path was bundled at. */
export function releaseImageURL(path: string) {
  return images[`../../../../releases/${path}`] ?? path;
}

/**
 * The version notes are filtered against. A local build has no release number
 * of its own, so it counts as the newest note: what you write locally shows.
 */
export const notesVersion =
  isLocalBuild && releaseNotes[0] ? releaseNotes[0].version : appVersion;

/** Notes up to the running version: notes merged ahead of their tag stay hidden. */
export const releasedNotes = releaseNotes.filter(
  (note) => compareVersions(note.version, notesVersion) <= 0,
);
