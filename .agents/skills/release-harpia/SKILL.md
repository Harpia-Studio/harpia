---
name: release-harpia
description: Cut, monitor, and publish standardized Harpia releases with human-written, machine-parseable notes. Explicit /release-harpia only.
disable-model-invocation: true
---

# Release Harpia

**Paths:** Resolve `references/` and `scripts/` relative to this `SKILL.md` directory (`.agents/skills/release-harpia/`).

Standardize Harpia version bumps, release commits, GitHub Actions monitoring, and user-facing GitHub Release notes so every release reads like a human engineer wrote it and follows a fixed Markdown contract that future Harpia in-app "What's New" features can parse reliably.

**Explicit invocation only:** Never auto-trigger this skill. Run it only when the user explicitly asks to cut, publish, or write notes for a Harpia release (for example `/release-harpia` or `$release-harpia`).

## Workflow

### 1. Preflight and Version Scope

1. Inspect the Harpia repository root: confirm clean `main`, check `git ls-remote --tags origin` for the latest stable `vX.Y.Z` tag, and list every commit since that tag (`git log --oneline <prevTag>..HEAD`).
2. Confirm the target version `X.Y.Z` with the user if not already stated.
3. Read `references/release-format.md` before drafting any release copy.

### 2. Cut the Release (skip if already tagged/published)

1. Update `"version": "<X.Y.Z>"` in all four synchronized packages:
   - `apps/desktop/package.json`
   - `apps/server/package.json`
   - `apps/web/package.json`
   - `packages/contracts/package.json`
2. Run the repo root version resolver (`resolve-next-desktop-version.ts` inside the repository's root `scripts` directory) and verify it outputs `{"skip":false,"version":"<X.Y.Z>"}`.
3. Commit on `main` as `chore(release): v<X.Y.Z>` (never include `[skip release]` when publishing) with a plain-English summary body, then `git push origin main`.
4. Wait for the `Desktop Release` workflow (`gh run list --repo Harpia-Studio/harpia --workflow desktop-release.yml --limit 3`) to finish and publish `v<X.Y.Z>` with its platform artifacts.

### 3. Draft Release Notes with `write-like-human`

1. Read `references/release-format.md` and the `write-like-human` skill (`~/.agents/skills/write-like-human/SKILL.md` plus `writing-rules/RULES.md`).
2. Group user-visible changes since `<prevTag>` into the fixed Harpia release-note contract (`## Highlights`, `## Added`, `## Changed`, `## Fixed`, optional `## Security` / `## Breaking Changes`, `## Platforms`, `## Full Changelog`). Drop internal-only refactors, CI tweaks, and raw commit hashes.
3. Write strictly in English, user-centric, concrete (real menu paths, real setting names, real platform behavior), with zero AI slop, zero em/en dashes, zero semicolons, zero inline colons in prose, zero bold-labeled bullets, and zero private/external company names.
4. Save the draft to a temporary `.txt` file (outside the repo, e.g. `/tmp/harpia-v<X.Y.Z>-notes.txt`).

### 4. Mandatory Verification Gate

Run BOTH validators on the draft before publishing:

```bash
node .agents/skills/release-harpia/scripts/lint-release-notes.mjs /tmp/harpia-v<X.Y.Z>-notes.txt
node ~/.agents/skills/writing-rules/scripts/cli.ts /tmp/harpia-v<X.Y.Z>-notes.txt
```

Fix every error and warning without loosening any rule. Re-run until both exit `0`.

### 5. Publish and Verify

1. Update the GitHub Release body:
   ```bash
   gh release edit v<X.Y.Z> --repo Harpia-Studio/harpia --title "Harpia v<X.Y.Z>" --notes-file /tmp/harpia-v<X.Y.Z>-notes.txt
   ```
2. Verify with `gh release view v<X.Y.Z> --repo Harpia-Studio/harpia --json name,tagName,url,assets,body` that the release URL, asset count, and rendered notes match.
3. Remove the temporary draft file and report the release URL, asset count, and final notes to the user.

## Hard Rules

- Never publish or push without explicit user instruction.
- Never paste raw `git log` dumps, commit SHAs, or internal ticket IDs into user-facing release notes.
- Never mention private or external company/repo names in Harpia release notes or commits.
- When committing changes to this skill itself without cutting a release, include `[skip release]` in the commit title so `desktop-release.yml` skips publishing.
