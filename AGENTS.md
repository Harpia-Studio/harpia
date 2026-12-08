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

## Local Context

If `AGENTS.local.md` exists at the repository root (gitignored), read it before starting work.
