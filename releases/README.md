# Release notes

One Markdown file per release, named after its version: `0.8.0.md`. This
folder is the only place release notes are written. The same file is shown:

- in the web app: the "What’s new" window after an update, and the full list
  behind the version at the bottom of the sidebar;
- on GitHub: the release that a `v0.8.0` tag creates (`.github/workflows/release.yml`);
- later on the public site, at `/releases/0.8.0`.

## Format

```md
---
version: 0.8.0
date: 2026-12-02
title: A short headline for the release
---

Optional intro paragraph.

## First change, in the user's words

One or two sentences on what people can do now.

![Parent picker](0.8.0/parent-picker.png)

## Smaller improvements

- One line each.
```

- Every `## ` heading is one item in the window; write it for users, not for
  the changelog of a pull request.
- Screenshots are optional. Put them in a folder named after the version
  (`releases/0.8.0/`) and link them relatively. Keep them small and focused
  on the one control that changed: crop to it, about 1200px wide at most,
  PNG or WebP, from the dark theme or the light one but not mixed in one
  release. Use sample data, never a customer's project.
- `pnpm test:releases` checks every file: front matter, the file name, at
  least one item, and that each image exists in the version's folder.

## Shipping a release

1. Add `releases/X.Y.Z.md` (and its images) in a pull request, with the date
   you plan to tag.
2. Merge, then `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. The release workflow deploys, then creates the GitHub release from the
   file. A tag without a file (a quick patch) gets GitHub's generated notes,
   and the app shows nothing new for it.

Open tabs notice the new version within a few minutes (or when they regain
focus) and offer to reload; after the reload the "What’s new" window opens
once per browser.
