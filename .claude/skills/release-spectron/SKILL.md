---
name: release-spectron
description: Cut a Spectron release. Turns releases/next.md into releases/X.Y.Z.md, merges it, tags vX.Y.Z, and watches the deploy and the GitHub release until production runs the new version. Use when the user says "release-spectron", "cut a release", "ship vX.Y.Z" or similar.
---

# Release Spectron

Production deploys only from a `vX.Y.Z` tag (`.github/workflows/release.yml`).
The tag's commit must already contain `releases/X.Y.Z.md`. The app's
"What’s new" window and the GitHub release are both built from that file. The
format is in `releases/README.md`.

Two steps are outward-facing and need the user's explicit yes in this session.
Ask for each one separately, and never assume a yes from earlier:

- **Approve the notes:** before the release PR is merged.
- **Push the tag:** this deploys to production.

## 1. Check the starting point

- `git fetch origin --tags`, and work from a clean checkout of `origin/main`.
- `main` must be green. Check `gh run list --workflow Main --branch main -L 1`;
  if it is red or running, stop and report.
- No Release run may be in progress. Check `gh run list --workflow Release -L 3`.
- Last release: `git tag --list 'v*' --sort=-v:refname | head -1`.

## 2. Make sure next.md covers what shipped

- List what merged since the last tag: `git log <last-tag>..origin/main --merges --format='%s%n%b'`,
  plus `gh pr view <n>` where a title is unclear.
- Compare that list with `releases/next.md`. If a user-visible change is
  missing, draft an item for it. Changes users never notice (refactors, tests,
  CI, internal tooling) stay out. AGENTS.md has the writing rules.
- If next.md is empty and nothing user-visible merged, say so and ask whether
  to release anyway. A tag without a notes file still deploys, and GitHub
  generates the notes for it.

## 3. Pick the version

Suggest one and let the user confirm or change it:

- Minor (`0.8.0` → `0.9.0`) when anything new can be done.
- Patch (`0.8.0` → `0.8.1`) for fixes only.
- A pre-release (`0.9.0-rc.1`) only when the user asks for one.

## 4. Write releases/X.Y.Z.md

1. Create a branch: `release/vX.Y.Z`.
2. Write `releases/X.Y.Z.md`:
   - front matter: `version: X.Y.Z`, `date:` (today, the day you will tag) and a short `title`;
   - then next.md's body, polished.
   - Keep the items in order of importance, with `## Smaller improvements` last.
3. Move the screenshots: `git mv releases/next/* releases/X.Y.Z/`, then
   rewrite `](next/` to `](X.Y.Z/` in the new file.
4. Empty `releases/next.md`. Keep the file, with nothing in it.
5. Check the result:
   - `pnpm test:releases` passes;
   - `node scripts/release-notes.mts X.Y.Z <owner/repo>` prints the GitHub body;
   - `node scripts/release-notes.mts X.Y.Z --title` prints the title.
6. Show the user the full file and the list of screenshots, and ask them to
   approve it (the first yes). Apply their edits and show it again until they say yes.

## 5. Merge

- Commit "Release notes for vX.Y.Z" and open a PR to `main` whose body is the
  notes.
- Wait for the checks, then merge with a merge commit, the repo's usual way.
- Wait for the `Main` run on the merge commit to go green.

## 6. Tag

Ask the user for the second yes: "Tag vX.Y.Z on <merge sha> and deploy to production?" Then:

```sh
git fetch origin
git tag -a vX.Y.Z -m "vX.Y.Z" <merge sha>
git push origin vX.Y.Z
```

## 7. Watch the deploy

1. Find the run: `gh run list --workflow Release -L 5 --json databaseId,headBranch,status`,
   which is the one with `headBranch` = `vX.Y.Z`.
2. Watch it in the background with `gh run watch <id> --exit-status`. Its jobs
   are verify → version → build (images) → deploy (SSH, then a health check) →
   github-release.
3. If it fails:
   - read `gh run view <id> --log-failed` and report the failing job and the
     cause;
   - do not move or delete the tag;
   - re-running is `gh run rerun <id> --failed`, or
     `gh workflow run release.yml --ref vX.Y.Z` for a fresh run (it must be the
     tag: other refs are refused). Ask before either one.

## 8. Verify

Check each of these, then report them:

- `curl -fsS https://app.spectron.dev/version.json` returns `{"version":"X.Y.Z"}`.
  Open tabs offer to reload within about five minutes.
- `curl -fsS https://app.spectron.dev/api/health` returns `{"status":"ok"}`.
- `gh release view vX.Y.Z` shows a published release, not a draft. A stable
  version is not marked prerelease, and the notes match the file.
- Every screenshot URL in the release body answers 200 (`curl -sI`).

Finally, report the version, the release URL, the run URL, and anything
that went wrong along the way.
