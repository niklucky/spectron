import {
  compareVersions,
  parseReleaseNote,
  type ReleaseNote,
} from "@spectron/shared";

declare const __SPECTRON_VERSION__: string;

/** The release this bundle was built as: 0.0.0-dev outside a tagged build. */
export const appVersion = __SPECTRON_VERSION__;
export const isDevBuild = /-dev$/.test(appVersion);

// Every note and screenshot in releases/ is part of the bundle: a few KB of
// text, and the images are fingerprinted into /assets like any other import.
const files = import.meta.glob<string>("../../../../releases/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
});
const images = import.meta.glob<string>(
  "../../../../releases/*/*.{png,jpg,jpeg,webp,gif}",
  { eager: true, query: "?url", import: "default" },
);

/** All release notes, newest first. A malformed file fails the build's tests, not here. */
export const releaseNotes: ReleaseNote[] = Object.entries(files)
  .filter(([path]) => !/\/README\.md$/i.test(path))
  .map(([path, text]) => parseReleaseNote(path.replace(/^.*\//, ""), text))
  .sort((a, b) => compareVersions(b.version, a.version));

/** The URL a release note's relative image path was bundled at. */
export function releaseImageURL(path: string) {
  return images[`../../../../releases/${path}`] ?? path;
}

/**
 * The version notes are filtered against. A dev build has no release number
 * of its own, so it counts as the newest note: what you write locally shows.
 */
export const notesVersion =
  isDevBuild && releaseNotes[0] ? releaseNotes[0].version : appVersion;
