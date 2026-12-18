<div align="center">
  <a href="https://getharpia.dev">
    <img src="./assets/harpia-banner.png" alt="Harpia Studio" width="100%" />
  </a>

  <br />
  <br />

**The Secure, Local-First Agent Development Environment (ADE).**
<br />
Run multiple coding agents in parallel with post-quantum secret isolation, policy guardrails, and zero-knowledge team review across Desktop, Web, and Mobile.

  <br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-D9531E?style=flat-square&labelColor=0F1115)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web%20%7C%20Mobile-E2E8F0?style=flat-square&labelColor=0F1115)](#repository-layout)
[![Install](https://img.shields.io/badge/Install-macOS%20%7C%20Linux%20%7C%20Windows-22C55E?style=flat-square&labelColor=0F1115)](./docs/HOW-TO-INSTALL.md)
</div>

---

Harpia is an open-source, local-first Agent Development Environment (ADE) that runs Claude Code, OpenAI Codex, Gemini / Antigravity, Cursor, Grok, OpenCode, Kiro, Pi, Muse, and fx behind one local Node WebSocket server. Security is enforced at the host boundary so agents never read raw secrets, bypass policy rules, or mutate primary checkouts unguarded.

## Features

| Feature                              | What it does                                                                                                                                                                                                                   |
| :----------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Post-Quantum Hybrid Crypto**       | Native Node 26 / OpenSSL 3.5 `X25519 + ML-KEM-768 + AES-256-GCM` envelopes and `Ed25519 + ML-DSA-65` signatures protecting Vault, OS keyring, tamper-evident `SealedAuditService` chains, policy integrity, and Collab.        |
| **Vault & CLI PATH Shims**           | Global, Project, and Folder secrets, per-session `PATH` shims with deterministic guards (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`), HTTP API Keys gateway, Agent Secret Shield output scrubbing, and Managed Sudo.  |
| **AWS SSO & Passkey Broker**         | Automated OIDC PKCE loopback sign-in and virtual passkey enrollment with zero credentials pasted in chat.                                                                                                                      |
| **Project Policy & Peer Guard**      | Layered `allow / ask / deny` rules across `file_write`, `shell_exec`, `git_mutation`, `network_access`, `peer_delegation`, `peer_message`, and `critical_setting`, plus single-use approvals and managed Git `pre-push` hooks. |
| **Zero-Knowledge Harpia Collab**     | Self-hosted PQC relay (`apps/collab-server`, SQLite WAL) for live spatial UI and DB reviews, with SHA-256 verified OTA updates, `ota-preflight` rollback, and portable `hcb_backup_v1_...` Backup Key recovery.                |
| **Inter-Chat AI Messaging**          | Bilateral session discovery, read, and messaging across projects (`harpia_thread_*`) with server provenance, `<peer_agent_message>` isolation, 6/120s rate limit, and `MAX_PEER_HOP_DEPTH=4`.                                  |
| **Cross-Model Workers & Agent CLI**  | Spawn child workers across providers (`delegate_task`, `MAX_WORKER_DEPTH=3`) and run `harpia-agent` with a narrowed `HARPIA_AGENT_TOKEN` (zero tokens in user terminals).                                                      |
| **Multi-Root Worktrees**             | Isolated per-task Git worktrees across single repos, monorepos, and multi-root folders with setup hooks and unmerged-commit protection.                                                                                        |
| **Just-in-Time MCP Hub**             | On-demand schema disclosure (`tool_search` / `tool_call`) across built-in and external MCPs (up to 90% less context overhead) plus `127.0.0.1` OAuth loopback sign-in.                                                         |
| **Built-in MCP Toolkits**            | Native Linear (28 tools + thread linking), GitHub/GitLab/Azure DevOps + Projects v2, Email (Gmail/IMAP/SMTP with Drafts-only mode), Browser (`preview_*`), and iOS/Android Devices (`device_*`).                               |
| **UI & DB Diagram Studio**           | Zero-emulator inline UI previews (`regionPatches`, multi-variant, anti-slop lint, Break-UI) and TypeORM/Prisma/SQL/Drizzle ERDs with before/after schema diffs.                                                                |
| **Telemetry & Usage Hub**            | SQLite FTS5 action search, Secret Shield scrubbing, exact `BigInt` nano-USD costs across 2,000+ LiteLLM models, frozen PR/issue scopes, and `.atel` export (`/usage`).                                                         |
| **Issues, Memory, Rules & WakaTime** | Kanban board (`/issues`), Akita AI Memory, universal auto-compact, `~/.agents/AGENTS.md` sync, Hooks/Workflows/Skills, and WakaTime/Wakapi tracking.                                                                           |

## Repository layout

| Path                                             | Role                                                                                                                         |
| :----------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `apps/server`                                    | Node WebSocket and HTTP server, Effect orchestration, providers, Vault, Policy Gate, AI Memory, Telemetry, WakaTime, and CLI |
| `apps/collab-server`                             | Standalone zero-knowledge PQC relay server with SQLite WAL and SHA-256 OTA self-updater                                      |
| `apps/web`                                       | React 19, Vite, and Tailwind CSS v4 web client                                                                               |
| `apps/desktop`                                   | Electron desktop app with isolated Production, Preview, and Dev profiles under `~/.harpia`                                   |
| `apps/mobile` and `apps/mobile-nitro`            | React Native and Nitro UI mobile clients for iOS and Android                                                                 |
| `packages/contracts`, `client-runtime`, `shared` | Shared Effect Schema wire contracts, reactive client runtime, and utilities                                                  |

## Getting started

For prebuilt desktop installers (Apple Silicon macOS, Linux x64 `.deb` / `.AppImage`, Windows x64), see [HOW-TO-INSTALL.md](./docs/HOW-TO-INSTALL.md).

To run from source, install [Vite+](https://viteplus.dev/guide/) (`vp`):

```sh
vp i
vp run dev          # web + server
vp run dev:desktop  # Electron desktop app
```

## Contributing, security, and license

Read [CONTRIBUTING.md](./.github/CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./.github/CODE_OF_CONDUCT.md) before opening a PR, and report vulnerabilities privately via [SECURITY.md](./.github/SECURITY.md). Licensed under [Apache-2.0](./LICENSE) (see [NOTICE](./NOTICE) and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)).
