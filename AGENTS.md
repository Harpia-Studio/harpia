# Harpia Studio — Agent Instructions

## Project

**Harpia Studio** (`github.com/Harpia-Studio/harpia`, `getharpia.dev`) is an open-source, cross-platform **Agent Development Environment (ADE)** for orchestrating multiple autonomous AI coding agents in parallel.

- **Core:** Rust + Tauri v2 (Tokio, `portable-pty`, Git worktrees, native IPC, headless remote server, standalone CLI).
- **UI:** React 19 + TypeScript + Vite + Tailwind CSS v4 + `shadcn/ui` + Zustand + `xterm.js`.
- **Brand:** Dark charcoal (`#0F1115`), pure white, silver-gray, rust-orange (`#D9531E`).
- **Legal entity:** Publicly everything is **Harpia Studio**. Legal copyright belongs to `JOAO PEDRO VIANA FREITAS LTDA (Joao Pster)` in `LICENSE`. Third-party open-source attributions live in `THIRD_PARTY_LICENSES.md` (and in the app's Open Source Licenses screen).

## Architecture Principles

See [`docs/architecture.md`](./docs/architecture.md) for the canonical monorepo layout (`crates/*`, `apps/desktop`, `apps/web`, `packages/protocol`, `packages/ui`) and key decisions:

- Keep business logic, Git/worktree orchestration, PTY management, vault/security, agent runtimes, and remote transport in pure Rust crates (`crates/*`) — keep `apps/desktop/src-tauri` thin.
- Keep `packages/ui` decoupled from Tauri-only APIs behind `HarpiaTransport` (`packages/protocol`) so the same UI works in Desktop and Remote Web (`harpia serve`).
- Shell out to `git` via `tokio::process::Command` (with admission pools and per-repo locks) rather than `libgit2` for mutations.
- Generate TypeScript protocol types from `crates/harpia-protocol` rather than duplicating schemas by hand.
- Keep changes minimal, typed, and well-tested (`cargo fmt`, `cargo clippy`, `cargo test`, TypeScript strict mode).

## Security, Privacy & Agility Principle

Harpia must protect user privacy and repository safety without killing day-to-day developer agility:

- **Gate only critical risks by default:** Out of the box, block or ask only on high-risk actions (secret access, policy/hook self-protection, remote pushes, destructive git commands, pipe-to-shell, and unsolicited repo Markdown writes outside temp/plan folders). Keep heavier OS-level sandboxing (`bwrap` / `sandbox-exec`) surgical and opt-in so builds, tests, Docker, and local tooling stay fast.
- **User-configurable everywhere:** Every guard rule must be configurable globally and per project so teams and individual projects can tighten or relax boundaries cleanly.
- **One-click permanent trust ("Always allow"):** Whenever an approval modal asks the user to authorize an action and permanent persistence is safe, offer an "Always allow" option (per project or globally) that writes a visible, revocable allow rule in Settings so the user is never nagged repeatedly for trusted actions.

## Testing Discipline

See [`docs/testing-standards.md`](./docs/testing-standards.md):

- Evaluate every test for real bug-catching value before writing it; never write tautological, mock-echo, trivial, or repetitive tests.
- Prefer real ephemeral boundaries (temp git repos, SQLite WAL, Axum `oneshot` / ephemeral-port WS, compiled CLI) and mock only at explicit boundaries (`HarpiaTransport`, OS/external network).
- Every bug fix gets a regression test; every security or policy guard gets a negative-control test proving it fails on violation.

## End-of-Milestone Quality Loop

At the end of every milestone, execute this autonomous quality loop before marking the milestone complete:

1. **Three Review Rounds:** Run 3 review rounds using a high-reasoning reviewer model (`pro` / Neon High) to analyze architecture, correctness, security, edge cases, and test quality, and resolve all valid findings with the medium-tier model (Neon Med).
2. **Self-Testing (Dev + Unit + E2E):** Run `pnpm verify`, `sh scripts/lint/run.sh check`, unit/integration/E2E tests, and verify the running app (`pnpm dev` / `harpia serve` + `harpia` CLI) end-to-end autonomously (no need to leave `pnpm dev` open for the user).
3. **Update `BACKLOG.md`:** Always update `BACKLOG.md` at the end of every milestone to check off completed items and keep remaining parity items accurate.
4. **Local Commit Only (Never Push):** Once all review rounds, tests, `BACKLOG.md` updates, and Trust Pyramid gates pass, commit locally with clean Conventional Commits + gitmoji (no AI attribution). Never run `git push` unless the user explicitly asks.

## Local Context

If `AGENTS.local.md` exists at the repository root (gitignored), read it before starting work.
