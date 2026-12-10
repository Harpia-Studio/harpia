<div align="center">
  <a href="https://getharpia.dev">
    <img src="./assets/harpia-banner.png" alt="Harpia Studio" width="100%" />
  </a>

  <br />
  <br />

  **The Secure, Privacy-First, Rust-Powered Agent Development Environment (ADE).**
  <br />
  Orchestrate, isolate, review, and ship with multiple autonomous AI coding agents in parallel.

  <br />

  [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-D9531E?style=flat-square&labelColor=0F1115)](./LICENSE)
  [![License Compliance](https://github.com/Harpia-Studio/harpia/actions/workflows/license-check.yml/badge.svg)](https://github.com/Harpia-Studio/harpia/actions/workflows/license-check.yml)
  [![CodeQL](https://github.com/Harpia-Studio/harpia/actions/workflows/codeql.yml/badge.svg)](https://github.com/Harpia-Studio/harpia/actions/workflows/codeql.yml)
  [![OpenSSF Scorecard](https://github.com/Harpia-Studio/harpia/actions/workflows/scorecard.yml/badge.svg)](https://github.com/Harpia-Studio/harpia/actions/workflows/scorecard.yml)
  [![Rust + Tauri v2](https://img.shields.io/badge/Core-Rust%20%2B%20Tauri%20v2-D9531E?style=flat-square&labelColor=0F1115)](https://tauri.app)
  [![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-E2E8F0?style=flat-square&labelColor=0F1115)](#tech-stack)
</div>

---

## Overview

**Harpia Studio** is an open-source, cross-platform, local-first **Agent Development Environment (ADE)** built for running multiple autonomous AI coding agents in parallel without giving up security, privacy, or performance.

Built from the ground up in **Rust** and **Tauri v2**, Harpia replaces Electron's memory overhead with a fast native desktop application, a standalone Rust CLI (`harpia`), and a headless remote server (`harpia serve`) sharing one typed protocol.

---

## Core Capabilities

| Capability | Description |
| :--- | :--- |
| **Parallel Git Worktrees** | Isolates each task and agent in its own Git branch, worktree directory, and terminal (including multi-repo TaskFolder workspaces) so agents never collide. |
| **Multi-Agent Orchestration** | Run and coordinate `Claude Code`, `OpenAI Codex`, `Gemini`, `Grok`, and custom CLI agents side by side with unified lifecycle management and automatic account switching. |
| **Vault, Policy Gate & Secret Shield** | Keep raw `.env` files, cloud credentials, and SSH keys away from autonomous agents via `harpia-vault` (`AES-256-GCM` sealed secrets, CLI Vault, API key loopback gateway, managed sudo approvals, and fail-closed OS MDM policies). |
| **Post-Quantum Collaboration Hub** | Built-in `harpia-hub` with hybrid post-quantum cryptography (`X25519 + ML-KEM-1024`, `Ed25519 + ML-DSA`) and E2EE collaboration topics for design and schema reviews. |
| **Native UI Studio & DB Diagrams** | Inspect, preview, and compare UI changes and database schemas natively inside the workspace without booting heavy external stacks. |
| **Native Diff, Review & PTY Terminals** | Multi-tab native terminals backed by Rust (`portable-pty` + `xterm.js`), side-by-side diff viewer, Git graph, blame, and inline review loops. |
| **Hybrid & Remote Targets** | Connect seamlessly to local repositories or remote headless Linux/macOS machines over SSH/WebSocket via `harpia serve`. |
| **Standalone Rust CLI (`harpia`)** | Native binary (`harpia run`, `harpia serve`, `harpia worktree`, `harpia vault`) sharing the exact same Rust core as the desktop app. |

---

## Architecture

Harpia Studio separates native system orchestration and cryptography from UI rendering using a shared Rust core:

```text
┌──────────────────────────────────────────────────────────────────────┐
│                               Frontend                               │
│   React 19 · TypeScript · Vite · Tailwind CSS v4 · shadcn/ui ·       │
│   Zustand · xterm.js · Diff Viewer · Command Palette (Cmd+K/Ctrl+K)  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Tauri IPC (local) / WebSocket (remote)
┌──────────────────────────────────▼───────────────────────────────────┐
│                            Desktop Shell                             │
│       Tauri v2 · Window Management · Native Menus · IPC Bridge       │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │
┌──────────────────────────────────▼───────────────────────────────────┐
│                              Rust Core                               │
│  ┌──────────────┐  ┌──────────────┐  ┌─────────────┐  ┌───────────┐  │
│  │ Git Worktree │  │  Vault & PQC │  │ Multi-Agent │  │  Remote   │  │
│  │ & Native PTY │  │ Policy Gate  │  │ Orchestr.   │  │ Hub/Serve │  │
│  └──────────────┘  └──────────────┘  └─────────────┘  └───────────┘  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │
┌──────────────────────────────────▼───────────────────────────────────┐
│                              CLI Binary                              │
│          harpia run · harpia serve · harpia worktree · vault         │
└──────────────────────────────────────────────────────────────────────┘
```

- **Rust Core (`crates/*`):** Owns Git worktrees and diffs, native PTY lifecycle (`portable-pty`), async scheduling (`tokio`), sealed secrets and policy enforcement (`harpia-vault`), post-quantum collaboration (`harpia-hub`), CDP browser integration (`harpia-cdp`), and remote transport (`harpia-server`).
- **Tauri Shell (`apps/desktop/src-tauri`):** Thin native wrapper exposing core capabilities over typed Tauri v2 IPC commands and event streams.
- **UI & Protocol (`packages/*`, `apps/desktop`, `apps/web`):** Shared React 19 + TypeScript workspace UI communicating through generated `ts-rs` types and `HarpiaTransport`.

---

## Tech Stack

- **Core & Backend:** Rust (Edition 2024), Tauri v2, Tokio, SQLite WAL, `portable-pty`, `aes-gcm`, `ml-kem`, `ml-dsa`, `ed25519-dalek`
- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, `shadcn/ui`, Zustand, `xterm.js`
- **CLI & Remote:** Rust (`harpia`, `harpia-hub`, `harpia-server`)
- **Target Platforms:** macOS (Apple Silicon & Intel), Windows, Linux (AppImage, `.deb`)

---

## Security & Privacy

Harpia Studio is built **local-first and privacy-first**:

- Bring your own API keys and agent subscriptions (BYOK/BYOS) with zero mandatory cloud dependency.
- Secrets and sensitive session state are sealed with authenticated encryption (`AES-256-GCM`) and zeroized in memory.
- Security policy and private vulnerability reporting: see [SECURITY.md](./SECURITY.md).

---

## Contributing & Community

Contributions are welcome! Please read our [Contributing Guide](./CONTRIBUTING.md) and [Code of Conduct](./CODE_OF_CONDUCT.md) before opening a pull request or issue.

- **Website:** [getharpia.dev](https://getharpia.dev)
- **Organization:** [github.com/Harpia-Studio](https://github.com/Harpia-Studio)
- **Discussions:** [GitHub Discussions](https://github.com/Harpia-Studio/harpia/discussions)

---

## License

Licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE), [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md), and [docs/licensing.md](./docs/licensing.md) for attributions and dependency license compliance rules.

<sub>Harpia Studio is a product of Joao Pster (JOAO PEDRO VIANA FREITAS LTDA).</sub>
