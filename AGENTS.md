# Agent notes

## Release notes: keep `releases/next.md` current

After every task that changes something people can see or use in Spectron
(the web app, the CLI, the public API or MCP), add or update an item in
`releases/next.md` in the same pull request. That file becomes the next
release's "What’s new" window and GitHub release, so write it for users:

- One `## ` heading per change, in the user's words, then one or two sentences
  on what they can do now. Not PR titles, not implementation details.
- Merge with what is already there: extend an existing item rather than add a
  second one about the same feature, and put one-liners in a
  `## Smaller improvements` list at the end.
- Leave out changes nobody outside the team notices: refactors, tests, CI,
  dependency bumps, internal tooling.
- A screenshot only when it helps: small, cropped to the control that changed,
  sample data, saved as `releases/next/<lower-case-name>.png` and linked as
  `![Alt text](next/<name>.png)`.
- `pnpm test:releases` checks the file.

Format and the shipping steps: `releases/README.md`. Cutting a release:
the `release-spectron` skill (`.claude/skills/release-spectron/SKILL.md`).
