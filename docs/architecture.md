# Harpia Studio — Architecture & Monorepo Structure

This document defines the canonical monorepo layout and core architectural decisions for **Harpia Studio**.

## Monorepo Layout

Harpia uses a single monorepo combining a **Cargo Workspace** (Rust) and a **pnpm Workspace** (TypeScript):

```text
harpia/
├── Cargo.toml                  # Cargo Workspace root
├── pnpm-workspace.yaml         # pnpm Workspace root
├── package.json                # Root workspace scripts (dev, build, lint, test)
├── crates/
│   ├── harpia-protocol/        # Shared RPC types, events, binary framing & TS bindings (ts-rs / specta)
│   ├── harpia-core/            # Git worktrees, agent runtime, SQLite WAL, file watcher, automations
│   ├── harpia-pty/             # Native OS PTY host & headless VT terminal emulator
│   ├── harpia-vault/           # CLI Vault, Sealed Secrets, API Keys Gateway, OS Secret Shield
│   ├── harpia-server/          # Headless remote daemon (`harpia serve`), WebSocket RPC + binary mux, SSH/E2EE
│   ├── harpia-cli/             # Standalone `harpia` CLI binary (run, serve, worktree, cli, secrets, keys, sandbox)
│   └── harpia-cdp/             # (Phase 2) External Chromium CDP controller & loopback proxy
├── apps/
│   ├── desktop/                # Thin Tauri v2 desktop shell (`src-tauri/`) & desktop entrypoint (`src/`)
│   └── web/                    # Thin SPA entrypoint served by `harpia serve` (consumes `packages/ui`)
└── packages/
    ├── protocol/               # Generated TS types & unified `HarpiaTransport` (Tauri + WebSocket adapters)
    └── ui/                     # React 19 + Tailwind v4 + shadcn/ui + xterm.js + Monaco + @pierre/diffs + Zustand
```

## Key Architectural Decisions

1. **Pure Rust Core, Thin Tauri Shell**
   - All domain logic, Git orchestration, PTYs, agent runtimes, vault/security, and remote transport live in `crates/*`.
   - `apps/desktop/src-tauri/` stays a thin adapter exposing `crates/*` through typed Tauri v2 commands, channels, and events.
   - `crates/harpia-cli` and `crates/harpia-server` consume the exact same Rust crates without duplicating logic.

2. **Unified `HarpiaTransport` Layer (Desktop + Web Parity)**
   - The UI in `packages/ui` never calls Tauri APIs or globals directly.
   - All backend communication goes through a single typed `HarpiaTransport` interface in `packages/protocol`, backed by:
     - **Desktop adapter:** Tauri v2 `invoke` / `Channel` / events.
     - **Web/Remote adapter:** WebSocket JSON-RPC + multiplexed 8-byte binary channels (for PTY and binary streams).
   - TypeScript schemas are generated from `crates/harpia-protocol` (`ts-rs` / `tauri-specta`) so Rust changes immediately type-check against the frontend.

3. **Git via `git` CLI (`tokio::process::Command`), Not `libgit2` for Mutations**
   - Git mutations and worktree operations shell out to the system `git` binary with a concurrency admission semaphore, per-repo mutation locks, timeout classification, and `--porcelain` parsers.
   - This preserves user Git hooks, SSH/GPG signing, credential helpers, sparse-checkout, and remote/WSL parity. Pure-Rust readers (`gix`) may be used selectively for hot read-only queries if needed.

4. **Isolated Security Crate (`crates/harpia-vault`)**
   - OS keyring/DPAPI sealing, `Global > Project > Folder` scoped secrets, authenticated CLI Vault, loopback API Keys Gateway, and OS Secret Shield (`bwrap` / `sandbox-exec`) live in a dedicated crate so security-critical code stays auditable and shared across Desktop and CLI.

5. **Decoupled Browser/CDP (`crates/harpia-cdp`, Phase 2)**
   - Because Tauri uses native OS WebViews (WebKit / WebView2) rather than Chromium, browser automation and CDP control live in an optional crate driving an external Chromium process over CDP.
