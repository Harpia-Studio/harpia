# Harpia Release Notes Format Contract

Harpia release notes follow a dual-layer Markdown contract inspired by Linear, Zed, Raycast, and Keep a Changelog. Every heading is fixed so a future in-app "What's New" feed can parse releases directly from the GitHub Releases API without fragile heuristics.

## Fixed Section Order

Include only sections that have real user-facing changes (except `## Highlights` and `## Full Changelog`, which are always required):

```markdown
One-sentence opening stating what this release brings and why it matters.

## Highlights

### Feature Name in Plain Words

Short 2 to 4 sentence paragraph explaining what changed, where to find it in Harpia (for example Settings -> CodeGraph), and any concrete limit or default behavior.

### Second Highlight (optional, max 3 highlights)

Short concrete paragraph.

## Added

- Add <concrete user-visible capability> in Settings -> <Page>.
- Support <platform or workflow> without <previous friction>.

## Changed

- Enable <setting> by default so <concrete outcome>.
- Update <behavior> to <new behavior>.

## Fixed

- Fix <visible symptom> when <specific condition>.

## Security

- Patch <vulnerability or hardening change>.

## Breaking Changes

- Require <migration step or compatibility note>.

## Platforms

- Linux (x64, arm64)
- macOS (arm64, x64)
- Windows (x64, arm64)

## Full Changelog

https://github.com/Harpia-Studio/harpia/compare/v<PREV>...v<NEXT>
```

## Writing Rules (Aligned with `write-like-human` and `writing-rules`)

1. **User-centric only.** If a user cannot see, feel, configure, or benefit from a change, omit it. Drop internal refactors, test-only commits, and CI plumbing.
2. **Concrete details over hype.** Name the real screen (`Settings -> Maintenance`), the real file (`~/.harpia/logs/agent-feedback.jsonl`), the real tool (`codegraph_explore`), or the real OS (`Windows`, `macOS`, `Linux`).
3. **Imperative action verbs on bullets.** Start bullets with `Add`, `Support`, `Enable`, `Update`, `Fix`, `Remove`, `Improve`.
4. **No bold-labeled bullets.** Write `- Add local JSONL mirroring for agent bug reports.` instead of `- **Local JSONL:** Added mirroring...`.
5. **Strict punctuation hygiene.**
   - Zero em dashes, en dashes, or `--` stand-ins.
   - Zero semicolons.
   - Zero inline colons in prose or headings (use colons only before a list, table, or code block, and inside URLs or paths).
   - Zero emoji in headings or bullet prefixes.
6. **Zero AI tics.** Never use `seamlessly`, `robust`, `comprehensive`, `leverage`, `empower`, `game-changing`, `worth noting`, `delve`, `it's not X, it's Y`, trailing gerunds (`, ensuring`, `, making`), or `, which` explainer tails.
7. **Honest limits.** When a feature has an OS restriction, opt-in toggle, or known boundary, state it plainly.
8. **Zero private names.** Never reference private or external company or repository names anywhere in Harpia release notes.
