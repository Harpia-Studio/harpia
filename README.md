<div align="center">
  <a href="https://getharpia.dev">
    <img src="./assets/harpia-banner.png" alt="Harpia Studio" width="100%" />
  </a>

  <br />
  <br />

  **The Rust-powered Agent Development Environment (ADE).**
  <br />
  Orchestrate, review, and execute multiple programming agents in parallel.

  <br />

  [![License: MIT](https://img.shields.io/badge/License-MIT-D9531E?style=flat-square&labelColor=0F1115)](./LICENSE)
  [![Rust + Tauri v2](https://img.shields.io/badge/Core-Rust%20%2B%20Tauri%20v2-D9531E?style=flat-square&labelColor=0F1115)](https://tauri.app)
  [![React 19 + TypeScript](https://img.shields.io/badge/Frontend-React%2019%20%2B%20TS-38BDF8?style=flat-square&labelColor=0F1115)](https://react.dev)
  [![Tailwind CSS v4](https://img.shields.io/badge/Style-Tailwind%20v4-38BDF8?style=flat-square&labelColor=0F1115)](https://tailwindcss.com)
  [![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-E2E8F0?style=flat-square&labelColor=0F1115)](#tech-stack)
  [![Status](https://img.shields.io/badge/Status-Early%20Development-D9531E?style=flat-square&labelColor=0F1115)](#overview)
</div>

---

## Overview

**Harpia Studio** is an open-source, cross-platform **Agent Development Environment (ADE)** built for orchestrating multiple autonomous AI coding agents in parallel.

Built from the ground up in **Rust** and **Tauri v2**, Harpia replaces Electron's memory overhead and latency with a fast, ultralight native desktop experience across macOS, Windows, and Linux.

> **Note:** Harpia Studio is currently in early active development. Documentation, architecture, and governance are being organized as the core foundation is built.

---

## Core Features

| Feature | Description |
| :--- | :--- |
| **Parallel Git Worktrees** | Isolates each task and agent in its own Git branch, worktree directory, and terminal so multiple agents can work on the same repository concurrently without conflicts. |
| **Multi-Agent Engine** | Run and coordinate multiple coding agents (`Claude Code`, `OpenAI Codex`, `Grok`, and custom CLI agents) side by side with unified lifecycle management. |
| **Native Diff & Merge Review** | Dedicated, clean diff viewer to inspect AI-generated changes line by line, leave review comments, and approve or merge safely. |
| **Fast Native PTY Terminals** | Multi-tab native terminals backed by Rust (`portable-pty`) and rendered with `xterm.js` for low-latency, real-time streaming per agent. |
| **Fluid IDE Interface** | Integrated chat with history, minimalist dark design system (`#0F1115` charcoal + `#D9531E` rust-orange), universal command palette (`Cmd+K` / `Ctrl+K`), modular panels, and resizable tabs. |
| **Hybrid & Remote Targets** | Connect seamlessly to local repositories or remote headless Linux/macOS machines over SSH via `harpia serve`. |
| **Rust CLI (`harpia`)** | Standalone native binary (`harpia run`, `harpia serve`, `harpia worktree`) sharing the exact same Rust core as the desktop application. |

---

## Architecture

Harpia Studio separates native system orchestration from UI rendering using a shared Rust core:

```text
┌──────────────────────────────────────────────────────────────────────┐
│                       Frontend (src-frontend/)                       │
│   React 19 · TypeScript · Vite · Tailwind CSS v4 · shadcn/ui ·       │
│   Zustand · xterm.js · Diff Viewer · Command Palette (Cmd+K/Ctrl+K)  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Tauri IPC (local) / WebSocket (remote)
┌──────────────────────────────────▼───────────────────────────────────┐
│                      Desktop Shell (src-tauri/)                      │
│       Tauri v2 · Window Management · Native Menus · IPC Bridge       │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │
┌──────────────────────────────────▼───────────────────────────────────┐
│                     Rust Core (crates/harpia-core)                   │
│  ┌──────────────┐  ┌──────────────┐  ┌─────────────┐  ┌───────────┐  │
│  │ Git Worktree │  │  Native PTY  │  │ Multi-Agent │  │  Remote   │  │
│  │  (git2-rs)   │  │(portable-pty)│  │  Orchestr.  │  │ SSH/Serve │  │
│  └──────────────┘  └──────────────┘  └─────────────┘  └───────────┘  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │
┌──────────────────────────────────▼───────────────────────────────────┐
│                      CLI Binary (crates/harpia-cli)                  │
│               harpia run · harpia serve · harpia worktree            │
└──────────────────────────────────────────────────────────────────────┘
```

- **Rust Core (`crates/harpia-core`)**: Owns all heavy and OS-level operations — Git worktrees and diffs (`git2-rs` / git subprocesses), native PTY lifecycle (`portable-pty`), async task scheduling (`tokio`), agent process spawning, and remote session transport.
- **Tauri Shell (`src-tauri/`)**: Thin native wrapper exposing `harpia-core` capabilities over typed Tauri v2 IPC commands and event streams.
- **React Client (`src-frontend/`)**: Responsive, keyboard-first workspace UI built with React 19, TypeScript, Tailwind CSS v4, `shadcn/ui`, and Zustand.
- **CLI (`crates/harpia-cli`)**: Headless and terminal-first interface (`harpia`) that reuses `harpia-core` directly for local automation and remote `harpia serve` hosts.

---

## Tech Stack

- **Core & Backend:** Rust, Tauri v2, Tokio, `portable-pty`, `git2-rs`
- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, `shadcn/ui`, Zustand, `xterm.js`
- **CLI:** Rust (`harpia`)
- **Target Platforms:** macOS (Apple Silicon & Intel), Windows, Linux (AppImage, `.deb`)

---

## Monorepo Structure

```text
harpia/
├── .github/                        # GitHub workflows, issue forms, and PR templates
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── feature_request.yml
│   │   └── config.yml
│   ├── workflows/                  # CI pipelines (Rust checks, frontend build, release)
│   └── PULL_REQUEST_TEMPLATE.md
├── assets/                         # Brand assets and horizontal banners
├── crates/                         # Shared Rust workspace crates
│   ├── harpia-core/                # Worktrees, git diffs, portable-pty, agent engine
│   ├── harpia-protocol/            # Shared IPC / WebSocket types & TS bindings (ts-rs)
│   ├── harpia-remote/              # SSH transport & headless server (`harpia serve`)
│   └── harpia-cli/                 # Standalone `harpia` CLI binary
├── src-tauri/                      # Tauri v2 native desktop shell & IPC commands
│   ├── capabilities/               # Tauri v2 security capability definitions
│   ├── icons/                      # Platform app icons (.icns, .ico, .png)
│   ├── src/                        # Main entrypoint, command handlers, state bridge
│   ├── Cargo.toml
│   └── tauri.conf.json
├── src-frontend/                   # React 19 + TypeScript + Vite + Tailwind v4 UI
│   ├── src/
│   │   ├── components/             # shadcn/ui primitives & modular IDE panels
│   │   ├── features/               # Worktrees, chat, PTY terminal, diff reviewer
│   │   ├── stores/                 # Zustand state stores
│   │   ├── lib/                    # Tauri IPC wrappers & remote client
│   │   └── styles/                 # Tailwind v4 theme & design tokens
│   └── package.json
├── packages/                       # Shared internal TS packages (UI kit, protocol types)
├── docs/                           # Architecture notes & design RFCs
├── Cargo.toml                      # Rust Cargo workspace root
├── pnpm-workspace.yaml             # pnpm monorepo workspace config
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── LICENSE
├── THIRD_PARTY_LICENSES.md
└── README.md
```

---

## Contributing & Community

Contributions are welcome! Please read our [Contributing Guide](./CONTRIBUTING.md) and [Code of Conduct](./CODE_OF_CONDUCT.md) before opening a pull request or issue.

- **Website:** [getharpia.dev](https://getharpia.dev)
- **Organization:** [github.com/Harpia-Studio](https://github.com/Harpia-Studio)

---

## License

Licensed under the [MIT License](./LICENSE). See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for open-source attributions.

<sub>Harpia Studio is a product of Joao Pster (JOAO PEDRO VIANA FREITAS LTDA).</sub>
