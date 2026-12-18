<div align="center">
  <a href="https://getharpia.dev">
    <img src="./assets/harpia-banner.png" alt="Harpia Studio" width="100%" />
  </a>

  <br />
  <br />

**The local-first Agent Development Environment (ADE).**
<br />
Run, isolate, review, and ship with multiple coding agents in parallel across Desktop, Web, and Mobile.

  <br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-D9531E?style=flat-square&labelColor=0F1115)](./LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web%20%7C%20Mobile-E2E8F0?style=flat-square&labelColor=0F1115)](#repository-layout)
[![Install](https://img.shields.io/badge/Install-macOS%20%7C%20Linux%20%7C%20Windows-22C55E?style=flat-square&labelColor=0F1115)](./HOW-TO-INSTALL.md)
</div>

---

Harpia is an open-source Agent Development Environment (ADE) that runs your own coding agent subscriptions behind one local Node WebSocket server. It drives Claude Code, OpenAI Codex, Gemini / Antigravity, Cursor, Grok, OpenCode, Kiro, Pi, Muse, and fx from the same workspace. You can drive those sessions from the Electron desktop app, the browser UI, or the iOS and Android mobile apps.

Running one agent in a terminal works fine at first. It breaks down once you have four threads editing two repositories at once, secrets sitting in `.env` files, and fifty MCP schemas eating half your context window. Harpia handles those problems at the host boundary so every provider gets the same worktree isolation, secret shielding, policy checks, memory, and telemetry.

## Multi-agent orchestration and inter-chat communication

Agents in Harpia can talk directly to each other instead of working blind. Any active or idle thread can discover, read, and message another thread in the same repository or across different projects using `harpia_thread_list`, `harpia_thread_search`, `harpia_thread_read`, `harpia_thread_send`, and `harpia_thread_wait`. The server stamps sender provenance on every peer message and wraps the payload in an XML-escaped `<peer_agent_message>` boundary. Peer messages cannot run slash or `/goal` commands, cannot self-send, hit a rate limit of 6 messages per 120 seconds, and stop at `MAX_PEER_HOP_DEPTH=4`.

A session on one provider can also spawn child workers on another provider or model. For example, an Antigravity thread can delegate a review or implementation slice to Claude or Codex through `orchestrator_capabilities`, `delegate_task`, `task_status`, and `task_cancel` (capped at `MAX_WORKER_DEPTH=3`). Every provider adapter gets the `harpia-agent` CLI on `PATH` through a per-runtime shim backed by a narrowed `HARPIA_AGENT_TOKEN`. That token covers only orchestration and session tools (never vault, secrets, files, devices, or external MCPs). Child spawners strip ambient tokens, and interactive user terminals get no agent tokens at all.

Each task can run in its own Git worktree across single repositories, monorepos, and multi-root workspace folders. You can attach or remove repositories mid-task, run setup hooks on checkout, and land finished branches back to `main` with unmerged-commit checks in place.

## Security, post-quantum cryptography, and Vault

Harpia runs on Node 26 and OpenSSL 3.5 with native hybrid post-quantum cryptography. Sealed envelopes combine `X25519 + ML-KEM-768 + AES-256-GCM`, and signatures combine `Ed25519 + ML-DSA-65`. Those primitives protect Vault secrets, OS keyring bundles, tamper-evident `SealedAuditService` log chains, policy integrity, and Harpia Collab payloads.

Credentials live in a local Vault scoped to Global, Project, or Folder levels. Agents run authenticated CLIs (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`) through per-session `PATH` shims and deterministic guards, or hit APIs through the local HTTP API Keys gateway without reading raw secrets. Agent Secret Shield scrubs leaked tokens from tool output. Managed Sudo classifies elevated commands before prompting, and the AWS SSO broker automates OIDC PKCE sign-in and virtual passkey enrollment so you never paste credentials into chat.

Project Policy layers global and per-project `allow`, `ask`, and `deny` rules across `file_write`, `shell_exec`, `git_mutation`, `network_access`, `peer_delegation`, `peer_message`, and `critical_setting`. Peer Guard escalates risky cross-agent requests for single-use human approval, and managed Git `pre-push` hooks protect primary checkouts.

## Just-in-Time MCP hub and built-in toolkits

Loading every MCP server at session start burns thousands of context tokens before the agent reads a file. Harpia exposes two stateless tools (`tool_search` and `tool_call`) across every provider so built-in toolkits and external HTTP or stdio MCP servers (`ExternalMcpHub`) load schemas only when asked. That keeps up to 90% more context free. OAuth-protected MCP gateways sign in through an ephemeral `127.0.0.1` loopback listener with `offline_access` refresh tokens, and an initialize probe detects optional-OAuth servers such as Context7.

| Built-in toolkit                 | What it covers                                                                                                                                            | Entry points                                                   |
| :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| Linear and thread linking        | 28 Linear tools (issues, comments, reactions, relations, attachments, cycles, projects, documents), 4 thread-linking tools, and multi-workspace switching | `linear_*`, `link_issue`, `unlink_issue`, `list_thread_issues` |
| GitHub, GitLab, and Azure DevOps | Pull requests, code reviews, CI logs, issue tracking, and standalone GitHub Projects v2                                                                   | `pull_request_*`, `list_issues`, `ci_logs`                     |
| Email                            | Search, read, draft, and send over Gmail, iCloud, Fastmail, Outlook, Yahoo, or custom IMAP and SMTP with local credentials and Drafts-only safety mode    | `email_*`                                                      |
| Browser and mobile devices       | Shared browser automation in the Browser panel plus live iOS Simulator and Android Emulator control in the Device panel                                   | `preview_*`, `device_*`, `html_preview`                        |
| UI and DB Studio                 | Inline zero-emulator UI screen previews and database ERD or migration diffs                                                                               | `studio_ui_*`, `studio_db_*`                                   |

## UI Studio, DB Diagram Studio, and Harpia Collab

UI Studio renders interactive web and mobile screen previews inside chat without booting an emulator. Agents inspect a real screen with `studio_ui_inspect`, apply surgical `regionPatches` or build divergent design variants, run static anti-slop linting with `studio_ui_lint`, and test Break-UI edge cases first. Database Diagram Studio (`studio_db_introspect` and `studio_db_diagram`) reads TypeORM, Prisma, SQL, and Drizzle schemas to render interactive ERDs, before-and-after schema diffs, migration risks, and generated SQL inline.

To review those UI revisions and schema diffs with teammates, Harpia ships a standalone zero-knowledge relay server (`apps/collab-server`) backed by SQLite in WAL mode. Clients encrypt every payload end to end with `X25519 + ML-KEM-768` and `Ed25519 + ML-DSA-65`, so the relay never sees plaintext. The collab server supports SHA-256 verified OTA self-updates from GitHub Releases with atomic symlink swaps, `/v1/admin/ota` endpoints, and automatic rollback via `ota-preflight` if a new release fails on boot. In Settings > Collab, you can export a portable `hcb_backup_v1_...` Backup Key file to store in a password manager or encrypted drive, then restore your Admin or Member identity (and thread decryption keys) on any machine.

## Telemetry, issues, memory, and daily workflow

The Usage hub (`mod+u` or `/usage`) runs on a native SQLite telemetry store with FTS5 full-text action search and Secret Shield scrubbing. It computes exact `BigInt` nano-USD costs by merging live LiteLLM pricing across more than 2,000 models. You can attribute spend to PRs and issues inside immutable frozen scopes, export scrubbed `.atel` SQLite snapshots, and open a Harness Analyst chat in one click.

| Workflow module                            | What it does                                                                                                                                        | Entry points                                                 |
| :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------- |
| Issues Kanban Board                        | Board and List views with drag-and-drop stages, priority filters, multi-workspace Linear switching, and live sidebar task linking                   | `/issues`, chat right sidebar                                |
| AI Memory (Akita)                          | Cross-session and cross-project retrieval, consolidation, session handoffs, and cross-project inbox messages via `ai-memory.toml` or git remotes    | `t3 memory`, Sidebar > AI Memory                             |
| Universal Auto-Compact                     | Native compaction settings on Claude Code and Codex plus automated `/compress` (Gemini CLI) and `/compact` (ACP agents) with anti-loop guards       | Settings > Providers                                         |
| Global Rules, Hooks, Workflows, and Skills | Syncs `~/.agents/AGENTS.md` with drift detection, manages Antigravity and Claude Code lifecycle hooks and Python workflows, and deduplicates skills | `t3 rules`, `/settings/skills`, Settings > Hooks & Workflows |
| WakaTime and Wakapi                        | Offline-queued heartbeats with exponential backoff, weighted multi-root Relay mode, and AI-assisted session tracking                                | `t3 wakatime`, Sidebar > WakaTime                            |

## Repository layout

| Path                      | Role                                                                                                                         |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------------- |
| `apps/server`             | Node WebSocket and HTTP server, Effect orchestration, providers, Vault, Policy Gate, AI Memory, Telemetry, WakaTime, and CLI |
| `apps/collab-server`      | Standalone zero-knowledge PQC relay server with SQLite WAL storage and SHA-256 OTA self-updater                              |
| `apps/web`                | React 19, Vite, and Tailwind CSS v4 web client                                                                               |
| `apps/desktop`            | Electron desktop wrapper with isolated Production, Preview, and Dev installs under `~/.harpia`                               |
| `apps/mobile`             | React Native mobile client for iOS and Android                                                                               |
| `apps/mobile-nitro`       | Nitro UI mobile client                                                                                                       |
| `packages/contracts`      | Shared Effect Schema wire contracts and RPC scope definitions                                                                |
| `packages/client-runtime` | Shared client connection and reactive state runtime                                                                          |
| `packages/shared`         | Shared runtime utilities                                                                                                     |

## Getting started

For prebuilt desktop installers on Apple Silicon macOS, Linux x64 (`.deb` and `.AppImage`), and Windows x64, read [HOW-TO-INSTALL.md](./HOW-TO-INSTALL.md). Intel macOS desktop builds are not included in automated releases yet.

To run from source, install [Vite+](https://viteplus.dev/guide/) (`vp`) and start the web and server stack:

```sh
vp i
vp run dev
```

To launch the Electron desktop app in development:

```sh
vp run dev:desktop
```

## Contributing and security

Read [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) before opening a pull request. Report security issues privately by following [SECURITY.md](./SECURITY.md).

## License

Harpia Studio is licensed under the [Apache License 2.0](./LICENSE). Third-party notices and licenses are listed in [NOTICE](./NOTICE) and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).
