<div align="center">
  <a href="https://getharpia.dev">
    <img src="./assets/harpia-banner.png" alt="Harpia Studio" width="100%" />
  </a>

  <br />
  <br />

**The Secure, Local-First Agent Development Environment (ADE).**
<br />
Orchestrate, isolate, review, and ship with multiple autonomous AI coding agents in parallel across Desktop, Web, and Mobile.

  <br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-D9531E?style=flat-square&labelColor=0F1115)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web%20%7C%20Mobile-E2E8F0?style=flat-square&labelColor=0F1115)](#architecture)
</div>

---

> **Unofficial Fork Notice:** Harpia is an independent, unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code (`Copyright (c) 2026 T3 Tools Inc.`). Harpia is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [NOTICE](./NOTICE) and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).

---

## Overview

**Harpia** is an open-source, cross-platform, local-first **Agent Development Environment (ADE)** for running multiple autonomous AI coding agents in parallel — including Claude Code, OpenAI Codex, Gemini / Antigravity, Cursor, Grok, OpenCode, Kiro, Pi, and Muse — with strong secret isolation, policy guardrails, multi-repo worktrees, persistent AI memory, universal context compaction, and remote/mobile control.

---

## Harpia Features

| Capability                            | Description                                                                                                                                                                                                                                                   |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Multi-Root Workspaces & Worktrees** | Orchestrate multi-repository workspaces in isolated per-task Git worktrees with dynamic add/remove, unmerged-commit protection, setup hooks, and MCP tools.                                                                                                   |
| **Vault & Secrets**                   | AES-256-GCM encrypted local vault for Global/Project/Folder `.env` secrets, API Keys HTTP Gateway, CLI Vault (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, etc.), Agent Secret Shield, Managed Sudo, temporary grants, and tamper-evident audit logs. |
| **Project Policy & Guardrails**       | Layered `allow / ask / deny` rules across file writes, shell commands, git mutations, network access, and critical settings, plus Peer Guard and managed Git `pre-push` hooks.                                                                                |
| **Global Agent Rules Sync**           | Single source of truth for `~/.agents/AGENTS.md` with one-click sync, drift detection, conflict protection, and backup/restore across every provider's instruction file.                                                                                      |
| **AI Memory (Akita)**                 | Native integration with Akita CLI or remote HTTP endpoints, multi-root auto-linking (`ai-memory.toml` / git remote), CLI commands, and a live Memory explorer panel.                                                                                          |
| **Universal Auto-Compact**            | Unified host-level auto-compact controls delegating natively to Claude Code (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` / `DISABLE_AUTO_COMPACT`) and Codex while driving `/compress` (Gemini CLI) and `/compact` (ACP agents) with anti-loop guards.                  |
| **Hour Tracking (WakaTime & Relay)**  | Offline-queued WakaTime/Wakapi heartbeats, weighted multi-root Relay mode, AI activity tracking, CLI inspection, and sidebar status pill.                                                                                                                     |
| **Multi-Surface & Remote-Ready**      | Electron desktop app (side-by-side Production, Preview, and Dev installs), Web app, iOS/Android mobile clients, and headless remote server (`harpia`).                                                                                                        |

---

## Architecture

- `apps/server` — Node WebSocket & HTTP server, event-sourced Effect orchestration, providers, Vault, Policy Gate, Global Rules, AI Memory, WakaTime, and CLI (`harpia`).
- `apps/web` — React 19 + Vite + Tailwind CSS v4 frontend.
- `apps/desktop` — Electron desktop wrapper bundling the server and web UI with side-by-side Prod / Preview / Dev isolation (`~/.harpia`).
- `apps/mobile` & `apps/mobile-nitro` — React Native / Nitro mobile clients.
- `packages/contracts` — Shared Effect/Schema wire contracts.
- `packages/client-runtime` — Shared client connection and state runtime.
- `packages/shared` — Shared runtime utilities.

---

## Getting Started

Install [Vite+](https://viteplus.dev/guide/) (`vp`), then run:

```sh
vp i
vp run dev
```

For Electron desktop development:

```sh
vp run dev:desktop
```

---

## Contributing & Security

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) before submitting a pull request.
- Report security vulnerabilities privately following [SECURITY.md](./SECURITY.md).

## License

Harpia Studio is licensed under the **[Apache License 2.0](./LICENSE)**. Upstream T3 Code source code notices and MIT license terms are preserved in [NOTICE](./NOTICE) and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).
