# Harpia Studio — Master Backlog

Authoritative, milestone-and-phase backlog for building **Harpia Studio** from monorepo bootstrap to 100% feature parity as a native **Rust + Tauri v2** Agent Development Environment (ADE).

> Architecture reference: [`docs/architecture.md`](./docs/architecture.md)

---

## Milestone 0 — Monorepo Foundation, Typed Protocol & CI

**Goal:** Runnable Desktop (Tauri v2), Web SPA, and CLI skeletons sharing one typed `HarpiaTransport` protocol, design system, and green CI.

### Phase 0.1 — Workspace & Build Scaffolding
- [x] Root Cargo Workspace (`Cargo.toml`) with crates: `harpia-protocol`, `harpia-core`, `harpia-pty`, `harpia-vault`, `harpia-server`, `harpia-cli`, `harpia-cdp`.
- [x] Root pnpm Workspace (`pnpm-workspace.yaml`, `package.json`) with `apps/desktop`, `apps/web`, `packages/protocol`, `packages/ui`.
- [x] Thin Tauri v2 desktop shell (`apps/desktop/src-tauri/`): window lifecycle, capabilities, 3 isolated channels (`prod`, `preview`, `dev` with dynamic per-worktree dev launcher), and channel-specific platform icons.
- [x] Thin Web SPA entrypoint (`apps/web/`) consuming `packages/ui` for `harpia serve`.
- [x] CI workflows (`.github/workflows/ci.yml`, `.github/workflows/trust-lint.yml`): `cargo fmt`, `cargo clippy`, `cargo test`, TS strict typecheck, lint, frontend build, multi-platform matrix, and Trust Pyramid `ratchet-gate`.

### Phase 0.2 — Protocol & Unified Transport
- [x] `crates/harpia-protocol`: versioned JSON-RPC envelopes, error taxonomy, capability negotiation, and 8-byte multiplexed binary channel framing (PTY, screencasts, tunnels).
- [x] Automated Rust → TypeScript schema generation (`ts-rs`) into `packages/protocol/src/generated/`.
- [x] Unified `HarpiaTransport` interface in `packages/protocol` with two clean adapters:
  - **Desktop adapter:** Tauri v2 `invoke` IPC.
  - **Remote/Web adapter:** WebSocket JSON-RPC + multiplexed binary channels.
- [x] Execution host dispatch layer (`local`, `remote`) failing closed on unavailable hosts.

### Phase 0.3 — Design System & Frontend Shell Core
- [x] Tailwind CSS v4 dark design system (`#0F1115` charcoal base, `#D9531E` rust-orange accent) + CSS-first `@theme` tokens.
- [x] Milestone 0 Mini-MVP shell (`packages/ui`) with channel/transport badges, live Rust RPC ping, live 8-byte binary frame echo, linked crate diagnostics, and Open Source Licenses modal (`THIRD_PARTY_LICENSES.md`).
- [x] Modular Zustand state store (`useHarpiaStore`).
- [ ] Full `shadcn/ui` primitive set + `i18next` scaffolding + error boundaries (rolled into M1/M11 as panels are built).

---

## Milestone 1 — Persistence, File Watcher, Git Engine & Workspaces

**Goal:** Rock-solid local storage, native filesystem watching, production-grade Git worktree engine, and complete workspace lifecycle management.

### Phase 1.1 — SQLite WAL Persistence & Profiles
- [ ] `rusqlite` WAL authority (`synchronous=FULL`, `checkpoint_fullfsync=ON`, `journal_size_limit`, `auto_vacuum=INCREMENTAL`, LRU prepared-statement cache, schema validation before WAL enable).
- [ ] Off-thread passive WAL checkpointing, atomic file publication (`temp + fsync + rename`), CAS write preconditions, file locking (`journal-file-lock` semantics), and pre-migration backups with quarantine/recovery.
- [ ] Multi-profile isolation (`local` and `cloud-linked` profiles), rolling `.bak` index recovery, and journaled cross-profile project copy/move (`moveIntent` crash recovery).
- [ ] OS MDM managed policy enforcement (macOS Managed Preferences, Windows Registry HKLM, Linux `/etc` JSON) failing closed on tampered policy.

### Phase 1.2 — Native Filesystem & Watcher Engine
- [ ] Strict authorized path containment (allowlist + registered worktree roots, dangling-symlink traversal blocking, WSL/UNC normalization and host approval).
- [ ] Native Rust file watcher (`notify` on macOS FSEvents + `SeenCreatedCache` / Windows `ReadDirectoryChangesW`, direct `inotify` + `eventfd` on Linux) with string-only path filtering, shallow `.git` mode, 50ms non-starving coalescing, bounded overflow backpressure, delivery-health canary, crash-fuse backoff, and faulty-root quarantine.
- [ ] Safe local file I/O: concurrent edit guard, open-file checks, macOS APFS `clonefile` & ACL handling, Windows rename retries.
- [ ] Bundled Ripgrep text search (`grep-searcher` / `rg`) with `maxResults` early-stop, timeout truncation, unreadable-entry filtering, and WSL path translation.

### Phase 1.3 — Git Subprocess Engine & Worktrees
- [ ] Priority & route-scoped `GitAdmissionScheduler` (`interactive` priority + starvation aging, `general`/`network`/`checkout` classes, per-route budgets, deferred slot release until child exit).
- [ ] Non-interactive Git env (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`), SSH policy env, offline env, process-tree termination, and ref/worktree mutation tracking.
- [ ] Pooled `git cat-file --batch` workers (immutable OID + stamped mutable buckets) with suspension hooks for Windows handle-lock safety during removal/move/pack.
- [ ] Local ref maintenance coordination (pause `pack-refs` during worktree add/remove), throwaway object quarantine, fork-remote sync/refspecs, rebase provenance & autostash, push-target reconciliation.
- [ ] Worktree creation (`--no-track -b`, `branch.<name>.base` lineage, `push.autoSetupRemote`, background base fast-forward, checkout progress meter, pre-warmed speculative checkout pool).
- [ ] Cone-mode sparse checkout worktrees (`--no-checkout` → `sparse-checkout init/set` → `checkout` with lock-retry and rollback) + O(1) FS sparse detection.
- [ ] Shared gitignored directories (`harpia.yaml` `worktree.sharedDirectories` + symlink paths), include-files, and symlink detection.
- [ ] Safe worktree removal: detached HEAD preservation, Windows native removal, missing/prunable gitlink recovery, MSBuild/regenerable-path detection, and per-repo serialized branch cleanup.

### Phase 1.4 — Workspace Lifecycle, Multi-Repo, Hooks & Cleanup
- [ ] Folder workspaces (non-git projects with multiple isolated instances), live `folder` → `git` upgrade preserving workspace IDs, hidden projects, repository icons, workspace emojis, and project groups.
- [ ] Multi-repo projects & TaskFolder workspaces (`create-multi`, nested repo discovery, per-member worktrees or symlinks/junctions with `extraRoots` fallback, attach/detach member, dirty-checkout refusal + atomic rollback).
- [ ] Workspace hooks (`harpia.yaml` + local overrides under `yaml`/`local`/`both` policy): `setup` and `archive` scripts with env injection, timeout, output cap, process-tree kill, and verified exit-0 archive gate.
- [ ] Workspace sleep / wake coordinating terminal host + chat hosts, `SleepingAgentSessionRecord` persistence, spawn-into-sleeping-worktree guard, and resume/retire flows.
- [ ] Sidebar label pinning, manual & smart sort order, parent/child nested worktree lineage, and generated-name retirement registry.
- [ ] **Soft-delete & Recently Deleted Workspaces recovery** (configurable retention 10/20/30/50/100, FIFO overflow eviction, undo bar, restore dialog).
- [ ] Crash-safe background removal (same-volume trash rename with `dev:ino` identity pinning against TOCTOU, watcher removal gates, startup resume for pending removals, orphan verification).
- [ ] Automated & manual Workspace Cleanup engine (single-flight runner, `du` space analysis, nested-first removal, post-removal transcript sweep, and fail-closed safety holds for active terminals, open chats, unsaved editors, and active orchestrations).

---

## Milestone 2 — Native PTY Engine, Persistent Daemon & Terminal UI

**Goal:** Ultralight, crash-resilient native terminals with persistent background daemon, headless VT replay, port discovery, and multi-pane `xterm.js` workbench.

### Phase 2.1 — Native OS PTY Host (`crates/harpia-pty`)
- [ ] Framed binary PTY bridge (`pty-bridge-v1`: `CMD_JSON`, `CMD_WRITE`, `CMD_FENCED_WRITE` with `expected_fg_pgid`, `EVT_JSON`, `EVT_DATA`, 16 MiB cap).
- [ ] Unix async-signal-safe `openpty`/`fork`/`exec` with `O_NONBLOCK` master, `IUTF8`, symlink `PWD`, `SIGHUP`→`SIGKILL` teardown, and `0o600` Unix socket (`SO_PEERCRED`/`getpeereid`).
- [ ] Windows direct Win32 `CreatePseudoConsole` ConPTY + kill-on-close Job Objects, `PATHEXT` sanitization, owner-SID Named Pipe + constant-time bearer token.
- [ ] Per-session 16 MiB bounded write queues on dedicated writer thread and `process_inspect` (`fg_pgid`, foreground process name).
- [ ] Live handover protocol (`prepareHandover` → causal stream freeze + 4 MiB/PTY buffering → controller claim → `resumeStream` with zero output/exit loss).

### Phase 2.2 — Persistent Terminal Daemon, VT Emulation & History
- [ ] Detached daemon process surviving desktop UI restarts with canonical atomic socket ownership (`link` → liveness probe → `rename`, never unlinking live sockets) and live daemon-to-daemon handover.
- [ ] Process resource isolation: Linux systemd transient user slices + cgroups v2 (`TasksMax`/memory), Windows Job Object limits, macOS login-session death watch.
- [ ] Spawn admission & runaway protection: cross-daemon terminal cap (`HostTerminalLedger`) and fork-bomb/process-growth circuit breaker.
- [ ] Headless VT terminal emulation (`alacritty_terminal`) supporting kitty keyboard protocol, `modifyOtherKeys`, OSC 7 CWD & title scanning, OSC link ranges, ConPTY DA1/reflow handling, view attribute queries (OSC 4/10/11/12), and idle suspend/LZ4 checkpoints.
- [ ] Durable terminal scrollback history (`HistoryManager`): incremental logs, LZ4 snapshots, recovery freezes, quarantine, tombstone-first async GC, and cold-restore replay.
- [ ] Out-of-process `ProviderRelay` with disk-backed spool, seq/ack cursors, byte-credit backpressure, pending-request holding across detach, and idle-stop policy.

### Phase 2.3 — Shell Readiness, Ports & Config Import
- [ ] Content-addressed shell wrappers (`zsh`, `bash`, `fish`, PowerShell OSC 133, Git Bash) with selective feature injection (`overlay`, `history`, `markers`, `ready`, `identity`, `startup`), `OSC 777` prompt-ready barrier, Windows Registry `PATH` merging, and Conda/env hygiene.
- [ ] Safe descendant process-tree termination (PID start-time reuse proof on POSIX, Job Object identity on Windows, self-browser kill guard).
- [ ] OS-native listening port discovery (macOS `netstat`/proc metadata, Linux `/proc/net/tcp` + socket inode owner, Windows), workspace attribution, `AdvertisedUrlWatcher` (PTY URL extraction reconciled with live PIDs), and `LocalhostWorktreeLabelProxy` (`<label>.harpia.localhost:<port>` HTTP + WS proxy with `Host` rewrite).
- [ ] Terminal config & theme importers: **Ghostty**, **Kitty** (recursive `include`), and **Warp Themes** (YAML worker with timeout/size caps) via shared `discover → load → map → preview` pipeline.

### Phase 2.4 — Terminal Workbench UI (`packages/ui`)
- [ ] `xterm.js` + WebGL + custom `StableCellFitAddon`, search, web links, ligatures, unicode11, and inline image addons.
- [ ] Imperative `PaneManager` with drag-and-drop split panes, pane column moves, layout presets, floating terminal panel, and standalone terminal popouts.
- [ ] Quick Commands (global + project + host-synced saved commands with shortcuts), tab color picker, inline rename, activity indicators, and `Ctrl+Tab` MRU switcher.

---

## Milestone 3 — Code Editor, Diff Review, Specialized Viewers & Forges

**Goal:** Full native code editing, single & combined multi-file AI diff review with inline notes, specialized document viewers, and multi-forge PR/MR workflows.

### Phase 3.1 — Code Editor, Autosave & File Lifecycle
- [ ] `MonacoEditor` with word wrap, EOL, whitespace, unicode highlight, format-on-save, final newline, gutter context menu, contextual path+line copy, large-paste guard, and view-state persistence.
- [ ] Debounced autosave, self-write registry, watcher reload coalescer, external file change banner & compare dialog, deleted-file handling, untitled rename, and drag-and-drop file open.
- [ ] Quick Open (`Cmd+P`), global Ripgrep search panel, file explorer tree, notes, script editor, and external editor launch (`VS Code`, `Zed`, custom).

### Phase 3.2 — Diff Review, Inline Comments & Conflict Resolution
- [ ] Single-file `DiffViewer` (inline & side-by-side, collapse unchanged regions, whitespace toggle, encoding selector, `ImageDiffViewer`, large-diff fallback).
- [ ] Virtualized multi-file `CombinedDiffViewer` (`uncommitted`, `branch`, `all`, `commit` modes) with collapsible file-tree sidebar, on-demand section loader, inline editing/save inside diffs, and commit header view.
- [ ] Inline agent/tool diff cards (`@pierre/diffs`), inline review comments/annotations, `SendNotesMenu` to send review notes directly to an agent, and file-reviewed tracking.
- [ ] Dedicated 3-way `ConflictReview` surface with conflict file tree, conflict navigation, and Monaco decorations.
- [ ] Interactive `GitGraphTab` (commit graph, ref menu, branch/author/message filters, checkout/cherry-pick/revert/diff actions) and live line `GitBlame` feeding the status bar.

### Phase 3.3 — Rich Markdown & Specialized Document Viewers
- [ ] **TipTap Rich Markdown Editor:** slash menu (`/`), formatting toolbar, tables, task lists, `<details>`, lowlight code blocks, `@` doc-links, emoji completion, image paste/drop/picker, lossless block reconciliation, spellcheck, and inline review annotations.
- [ ] **Markdown & HTML Preview:** web-worker renderer, TOC sidebar, frontmatter toggle, scroll sync, Mermaid diagram viewer/modal (pan/zoom), and PDF export.
- [ ] **Jupyter Notebooks (`.ipynb`):** cell editors, MIME/HTML/ANSI/image outputs, Python environment discovery, and `ipykernel` execution bridge (`execute`, `interrupt`, `shutdown`).
- [ ] **CSV Viewer/Editor:** auto-delimiter detection, editable `CsvGrid` with clipboard/selection, and worker-backed `CsvPagedViewer` for large files.
- [ ] **PDF Viewer:** `pdf.js` range transport, find (`Cmd+F`), zoom persistence, and interactive PDF form filling/drafts.
- [ ] **Media Viewers:** `ImageViewer` (pan/zoom, PNG export, carousel), SVG viewer, audio/video `MediaViewer`, and binary open-in-default-app.

### Phase 3.4 — Source Control & Multi-Forge PR/MR Workflows
- [ ] Staging, commit, amend, branch management, base-ref picker, detached HEAD badge, AI commit/PR message generator with `{variable}` recipe chips, and PR template + linked-issue parsing.
- [ ] Unified `HostedReviewInfo` abstraction with lookup caching, pacing, rate-limit budget floor, and merged-head equivalence checks.
- [ ] **GitHub:** multi-account `gh`/token auth, GHES, PR CRUD, stacked PRs (`createStackedHostedReview`), merge/auto-merge, review threads + resolution + reactions, file-viewed sync, CI check runs + job logs + "Fix with AI", `pr-watch` live SQLite watcher, issues, and GitHub Projects v2 GraphQL.
- [ ] **GitLab:** known-host probing, MR CRUD/diffs/discussions/approvals, pipeline job graph & mutations, issues & work items.
- [ ] **Bitbucket, Azure DevOps & Gitea:** auth, repo ref resolution, branch PR lookup/creation, build/commit status checks.

---

## Milestone 4 — Multi-Agent Engine, Multi-Account, Native Chat & Media

**Goal:** Parallel autonomous agent orchestration across 47 TUI + 25 structured/ACP providers with multi-account auto-switching, durable native chat, checkpoints, and voice dictation.

### Phase 4.1 — Agent Runtime, ACP & Provider Catalog
- [ ] **47 TUI/PTY Agent Catalog:** configurable launch engineering (`promptInjectionMode`, draft prefill flags/env, preflight trust, paste-ready signals, retry budgets, CSI-u key encodings, OSC color query suppression) + `claude-agent-teams` pane wrapper.
- [ ] **Native Structured Adapters:** `claude` (Agent SDK / stream-json, prompt-cache clock, subagent nav), `codex` (App-Server, TOML config mirroring, trust promotion), and `pi` (JSONL-RPC, managed extensions).
- [ ] **22 ACP Dialects & Shared ACP Server:** JSON-RPC stdio client, hourly SHA-256-verified ACP Registry binary downloader, multiplexed shared ACP server with concurrent chat leases, and dialect hooks (effort variants, session steering, reactive wakeups, elicitation forms/URLs, detached replies, provider retry notices, headless text tasks).
- [ ] Managed CLI discovery/updates, agent hooks & hook listener, workspace trust policies, child sessions, session continuation, and command-failure handling.

### Phase 4.2 — Multi-Account, Auto-Switching & Usage Analytics
- [ ] Isolated multi-account homes & auth flows for Claude (`CLAUDE_CONFIG_DIR`), Codex (`CODEX_HOME`), Cursor, Grok, and managed-data providers with drag-reorder, pause, and system-default lanes.
- [ ] **Automatic Account Switching:** watches `usageLimitCut`, respects cooldowns/paused accounts/priority order, verifies transcript continuity, and resumes automatically.
- [ ] **Live Quota / Rate-Limit Polling:** 13 provider fetchers (`claude`, `codex`, `gemini`, `antigravity`, `opencode-go`, `kimi`, `minimax`, `grok`, `zcode`, `muse`, `cursor`, `copilot`, `deepseek`) with viewer-aware polling and status bar meters.
- [ ] **Historical Token & Cost Analytics:** background scan worker with JSONL byte-offset checkpointing, worktree & automation-run attribution, calendar rollups, and model pricing estimates.

### Phase 4.3 — Native Chat, Journal, Auto-Compact & Checkpoints
- [ ] **SQLite Session Journal:** WAL admission/relief, worker reader pool + writer queue, command receipts, context epochs, queued messages (pause/edit-leases/move/batch), folded projections, text-tail streaming, and tool-output compaction.
- [ ] **Auto-Compact:** configurable per-agent token threshold compaction + idle prompt-cache compaction (before 1h cache expiry), respecting active child work, queued sends, and workspace sleep.
- [ ] **Recovery & Restart Resume:** `AgentSessionRecoveryCapsule`, automatic continuation ledger, crash-cut markers, and usage-limit wait/relaunch chains.
- [ ] **Git Rewind Checkpoints & Forking:** pre-turn working tree + index + untracked/LFS checkpoint capture in SQLite, transactional restore on rewind, and `checkpoint`/`tip`/`portable` chat forking.
- [ ] **Transcript Import & Cross-Session Search:** import/tail native transcripts across providers (JSONL, SQLite, zstd rollouts, WSL/SSH bridges) + full-text session search index.
- [ ] **Native Chat UI:** structured turns, streaming tool cards, inline diff cards, composer, queued follow-ups, automatic chat naming, chunked file/image attachments, clipboard image conversion, inline visuals, and surface switching (Native Chat ↔ CLI).

### Phase 4.4 — Artifacts & Voice Dictation
- [ ] **Artifacts:** idempotent create/update/publish/unshare HTML & Markdown artifacts with crash-recovery intents and expiration tracking.
- [ ] **Local & Cloud Speech / Dictation:** local GGUF STT worker (`transcribe-cpp`: Parakeet, Whisper, SenseVoice, Nemotron) with Silero VAD, GPU→CPU fallback, SHA-256 downloads, mic test panel; OpenAI-compatible cloud STT; repo-aware custom vocabulary + optional LLM dictation cleanup.

---

## Milestone 5 — Security Suite (`crates/harpia-vault`)

**Goal:** Zero-plaintext credential architecture protecting secrets, authenticated CLIs, API keys, browser passwords, and sensitive files from autonomous agents.

### Phase 5.1 — OS Keyring, Host Sealing & Project Secrets
- [ ] Cross-platform `SecretStore` (`os-keychain` via `keyring`/Keychain/Secret Service/DPAPI, headless `host-key` AES-256-GCM + HKDF-SHA256, protection-gap reporting).
- [ ] Atomic credential file I/O (`0600`/`0700` POSIX + Windows DACLs, serialized per-path queue, inode+birthtime cache invalidation).
- [ ] **Scoped Project & Global Secrets:** `Folder (deepest) > Project > Global` precedence, stage filtering (`build`/`runtime`/`both`), `direct` vs `sealed` agent exposure, bulk `.env` import, and 4 binding kinds: `host-vault`, `host-env`, `aws-secrets-manager`, and `onepassword` (`op inject` batching + prefix allowlist).

### Phase 5.2 — Sealed CLI Vault
- [ ] 13 providers (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, `eas`, `vercel`, `fly`, `supabase`, `kubectl`, `docker`, plus `custom` blocking shells/interpreters).
- [ ] Policy engine: `never` / `ask` / `allow-readonly`, verified-bot allowlist, daily limits, `defaultArgs`, paired/remote caller denial.
- [ ] Command classifier & exfiltration blocker: denies universal exfil flags (`--debug`, `--log-http`, `--show-token`, `--with-decryption`, etc.) and provider-specific secret-read subcommands; classifies `readonly` vs `mutating` vs `denied`.
- [ ] Ephemeral RAM-backed (`/dev/shm` or `0700`) bundle materialization, isolated env stripping inherited auth vars, post-run OAuth/session refresh re-sealing (`bundleRevision` CAS), stdout/stderr secret scrubbing, and post-run shredding.

### Phase 5.3 — API Keys & Local Loopback HTTP Gateway
- [ ] Key policy model: exact `allowedHosts`, `allowedMethods`, header/query attach rules, `envAllowed`, `agentAccess`, `dailyLimit`.
- [ ] Direct HTTPS proxy (`harpia http --key`): rejects embedded URL credentials, never follows redirects (`redirect: manual`), payload/timeout caps, post-approval recheck, and response header/body scrubbing.
- [ ] Lazy `127.0.0.1:<ephemeral>` `ApiKeyGateway` (`harpia keys run` & bot launches): `Origin`/DNS-rebinding `Host` guard, placeholder env + `<ENV>_BASE_URL`, 12h/lease grants, max 16 in-flight per grant, fence-scoped bot launch revocation.

### Phase 5.4 — Hybrid Agent File Protection, OS Secret Shield & Approval Audit
- [ ] 3-mode file protection rules (`allow` > `hard` > `soft-scrub` precedence) covering `.env*`, private keys, service accounts, `.npmrc`, `.tfstate*`.
- [ ] **Mode 1 (Soft + Scrub):** standalone `PreToolUse` guard hook inspecting file tools and shell command segments (unwrapping wrappers/redirects/recursive ops) + workspace secret priming into output scrubber.
- [ ] **Mode 2 (Hard OS Sandbox):** Linux **Bubblewrap (`bwrap`)** (`--tmpfs` over home credential dirs, `--ro-bind /dev/null` over workspace `hard` files, optional `--unshare-pid`, bounded scan fail-closed) and macOS **Seatbelt (`sandbox-exec`)** `(deny file-read* ...)`.
- [ ] **Unified Approval & Sealed Audit:** serialized 1-at-a-time prompt queue, macOS Touch ID + native in-app modal + desktop notification + headless OS dialog fallback; two-phase `SecretStore`-encrypted NDJSON `SealedAuditLog` (`started` fsynced before unseal, fails closed on write error).
- [ ] **Browser Password Store:** sealed logins/notes, Chromium/CSV import, exact-origin agent login with `networkTaint` guard and post-fill DOM/eval read tainting.

---

## Milestone 6 — Standalone Rust CLI (`crates/harpia-cli`)

**Goal:** Fast, single-binary Rust CLI exposing full parity across all 53 command domains for both humans and autonomous agents.

### Phase 6.1 — CLI Runtime & Core Domains
- [ ] Fast-path `--version` & `mcp stdio-bridge`, declarative command parser, JSON/human output formatting, host/remote targeting, diagnostics, and `agent-context` introspection.
- [ ] Core workspace & terminal commands: `open`, `status`, `worktree` (`list|show|activate|sleep|current|rm|ps|create|create-multi|add-repo|remove-repo|set`), `terminal` (`list|show|read|wait|stop|create|switch|rename|split|close|send|set-pane-title`), `project`, `repo`, `reference`, `workspace cleanup`.
- [ ] Files, search, ports, chat & artifacts: `file` (`open|diff|open-changed`), `search`, `ports`, `chat rename`, `artifacts`.

### Phase 6.2 — Security, Agent, Orchestration, Bots & Integrations CLI
- [ ] Security commands: `cli` (`list|run|shield-status`), `secrets` (`list|run`), `sandbox run`, `keys` (`list|run`), `http`.
- [ ] Agent & account commands: `account`, `auth`, `profile state`, `agent` (`launch|installed|models|list|show|read|send|wait|hooks`), `claude-teams`.
- [ ] Orchestration, bots & automations: full `orchestration` command suite, `automations`, `webhooks`, `bot`, `bot item`, `bot google-setup`, `bot composio`.
- [ ] Extensions & integrations: `mcp`, `skills`, `plugin`, `linear`, `jira`, `slack`, `google` (`gmail|calendar|contacts|drive|docs|sheets`), `speech`.
- [ ] Remote, browser & visual automation: `host`, `environment`, `pair`, `serve`, `terminal-daemon`, `vm`, `browser` (full navigation/DOM/tabs/profiles/cookies/network/passwords/mouse suite), `computer`, `emulator`.

---

## Milestone 7 — Orchestration, Bots, Automations & External Connectors

**Goal:** Autonomous multi-agent DAG coordination, persistent bot personas, scheduled/event-driven background runs, and full third-party workflow integrations.

### Phase 7.1 — Multi-Agent Orchestration & Peer Guards
- [ ] SQLite orchestration database (`runs`, `tasks`, `dispatch_contexts`, `worker_dispatches`, `messages`, `deliveries`, `decision_gates`, `question_threads`, `federated_dispatches`, `peer_runs`, `bot_groups`).
- [ ] DAG coordinator (`decomposing` → `dispatching` → `monitoring` → `merging` → `done`): ready-task polling, concurrency cap, stale-base guard (>20 commits drift), 3-failure circuit breaker, human decision gates, nested worker depth limits, and Windows brief pointers.
- [ ] Typed mailbox & wakeup router delivering to both PTY terminals and structured chats, coalescing/batching, slept-workspace wakeup, Worker Dock projection, and cross-machine federation over paired servers.
- [ ] **Peer Guards & Anti-Loop Protection:** blocks privilege escalation, requires human confirmation dialog for cross-project/elevated peer sends, wraps trust-boundary envelopes, rate-limits pairs (6 msgs / 120s), and sanitizes blocked prose in `worker_done` payloads.

### Phase 7.2 — Autonomous Bots & External Conversations
- [ ] Bot home (`~/.harpia/bots/<folder>`): managed `AGENTS.md`/`CLAUDE.md`, user-owned `SOUL.md`, `MEMORY.md`, `memory/*.md`, `skills/`, avatars/mascots/AI avatar generation, first-run onboarding, and live rules delta updates.
- [ ] **Bot Memory & Nightly Tidy-Up:** index line cap, protected owner lines, scheduled nightly toolless LLM compaction with line-hashed ops (`merge`/`retire`/`demote`, <=25% loss cap), Undo history, and turn-end salvage.
- [ ] **Look Around** scheduled read-only suggestion runs, **Bot Items** (structured tracking with `--ask`/quick-reply options, optimistic concurrency, linked PRs/workers), and **Bot Groups** (multi-bot rooms with verified root-request anchoring).
- [ ] **External Conversations & Slack Mirror:** bind Slack/GitHub/Linear threads to bot chats, turn-end receipts, Slack card JSON, and bidirectional owner message mirroring.
- [ ] **Bot Sharing & Team Sharing:** archive export/publish by link (stripping secrets/memory), review-before-install, team shared-with-me isolated chats, and held-message cloud queuing.
- [ ] **Bot Tool OAuth 2.1 & Loopback MCP Tool Relay:** host-side PKCE/RFC 7591/8707/9207/7009 OAuth, per-launch bearer tokens, schema normalization, API key placeholder injection, and daemon-held relay fronts.

### Phase 7.3 — Automations & Webhooks
- [ ] 60s tick scheduler: cron/interval schedules, one-shot `--once` waits with deadlines, per-automation serialized lanes, restart catch-up, dark-wake gating, and sleep-drift reporting.
- [ ] Event triggers: **Slack** (`mentioned`/`message`/`reaction`), **GitHub** (21 event kinds incl. `watch-pr`, CI, reviews, conflicts, deploys, security alerts), **Linear** (`assigned`/`mentioned`/`issue_created`/`issue_moved`), **Webhooks** (cloud-minted triggers with filters, per-account/host caps, ledger & recovery), and local-only **Google** (`gmail.new_email`, `calendar.starting_soon`).
- [ ] Target routing (existing workspace, new worktree, terminal, bot chat), terminal retention, per-run token attribution, and external automation manager discovery.

### Phase 7.4 — Issue Trackers, Productivity & Time Tracking
- [ ] **Linear:** multi-workspace OAuth, teams/projects/views/issues/comments/relations CRUD, image handling, MCP cursor support, concurrency & read-budget control.
- [ ] **Jira:** Cloud Gateway & site auth, bidirectional ADF ↔ Markdown converter, projects/filters/agile fields, issue/comment/attachment/transition CRUD.
- [ ] **WakaTime Hour Tracking:** embedded `wakatime-cli` management, `~/.wakatime.cfg` codec, OAuth/API key store, offline heartbeat buffer, AI agent work tracker, **Relay mode** (multi-project selection, dynamic 30s+ intervals, organic project rotation, primary project weights), multi-host switcher, and status bar widget.
- [ ] **Google Workspace, Slack & Composio:** OAuth/service-key flows, Gmail, Calendar, Drive, Docs, Sheets, Contacts, PDF text worker, Connector Cloud wake socket, and Composio bot tool/event polling.

---

## Milestone 8 — AI Memory, Global Rules, Skills, MCP & Plugins

**Goal:** Persistent cross-project knowledge, canonical global rules sync, reusable skills, host-wide MCP multiplexing, and an extensible plugin runtime.

### Phase 8.1 — AI Memory & Global Rules
- [ ] **AI Memory:** pluggable provider architecture (Akita integration: one-click install/setup, `.ai-memory.toml` auto-linking, wiki CRUD & hybrid search, import/export OKF/backup/markdown, maintenance actions `lint`/`forget-sweep`/`curator`/`compact`, right-sidebar panel, and remote RPC support).
- [ ] **Global Agent Rules:** canonical `~/.agents/AGENTS.md` with exclusive lock, atomic symlink-preserving writes, managed-copy SHA-256 tracking, conflict resolution (`refuse`/`backup-and-replace`/`import-and-replace`), and sync across **10 agent targets** (`claude`, `codex`, `gemini`, `opencode`, `copilot`, `qwen-code`, `droid`, `amp`, `pi`, `goose`).

### Phase 8.2 — Skills & MCP Servers
- [ ] **Skills:** multi-root discovery (user/workspace/WSL/remote/plugin), auto-updated bundled skills with tree-digest verification, transactional file-locked install/delete, deterministic `.tar.gz` packaging, share-skills unlisted links, and 13 built-in bot template skills.
- [ ] **MCP Servers:** host-wide HTTP & stdio catalog, **Shared Process Servers** (run stdio once, multiplex over loopback HTTP+SSE), OAuth sign-in & key storage, config import/sync across **11 agents** (atomic JSON/JSONC/TOML edits), and per-session HTTP/stdio bridges.

### Phase 8.3 — Plugin System
- [ ] Local, dev (live-watched), community, and private Git marketplaces with team policies, auto-updater, rollback candidates, and remote kill-list revocation.
- [ ] SHA-256 content verification, per-capability consent gating, audit log, and encrypted plugin secrets store.
- [ ] Contribution points: language packs, app/terminal themes (with image/video backgrounds), icon themes, syntax grammars, VM recipes, artifact packs, new-file templates, custom commands, workspace hooks, status-bar items, custom editors, and MCP sync.
- [ ] Isolated out-of-process plugin worker pool (capability-checked RPC, restart-loop guard) and sandboxed plugin UI panels (`plugin-frame-*`).

---

## Milestone 9 — Remote Execution, Headless Server, SSH, WSL, VMs & Mobile

**Goal:** Transparent local-and-remote execution across SSH hosts, headless `harpia serve` servers, paired machines, WSL distros, ephemeral VMs, and mobile companions.

### Phase 9.1 — SSH Transport & Port Forwarding
- [ ] Dual SSH engine: `russh` + `russh-sftp` paired with system `ssh` CLI fallback (`ControlMaster`, `ssh -G`, `~/.ssh/config` `Include`, `ProxyCommand`, FIDO keys, keyboard-interactive, agent signing).
- [ ] Strict `known_hosts` + internal host-key store with downgrade-resistant algorithm ordering and synchronous verify callback.
- [ ] Binary-framed JSON-RPC 2.0 `SshChannelMultiplexer` (control vs ordinary lanes, seq/ack, backpressure, App Nap wake-gap rebasing, `rpc.cancel`).
- [ ] `SshPortForwardManager` (local, dynamic SOCKS, IPv6 loopback probe, rollback, persistent & ephemeral forwards, host-key fingerprint check), remote file browser, and SFTP/exec file transfers.

### Phase 9.2 — Headless Daemon (`harpia serve`) & Managed Servers
- [ ] Standalone Rust `harpia serve` binary (`crates/harpia-server`): Unix socket / Named Pipe + Axum WebSocket server, network source guard (loopback, LAN RFC1918, Tailscale, gated public), static `apps/web` SPA hosting, single-instance lock with boot-id + stale-lock reclaim, and idle-exit monitor.
- [ ] Managed server lifecycle: SSH-tunneled loopback connections, queued start/stop/update/rollback transactions, staged release slots, terminal census + restart admission closure, and unchanged-state rollback protection.
- [ ] Catalog & workspace migration cutover: source fence verification, chunked scrollback/blob transfer, delta moves, and rollback.

### Phase 9.3 — Paired Servers, E2EE & Mobile Cloud Relay
- [ ] Cross-machine server pairing (`harpia pair`) with **E2EE v2** (`crypto_box` / ECDH + `transcriptHashB64` pinning + compressed binary frames + outbound memory budget), device-token/key lineage, and mobile RPC method allowlists (`paired-desktop`, `default-scope-host`, `execution-host`).
- [ ] Outbound `DesktopRelayService` + `RelaySessionBroker`: demand-driven connection, RTT region probing, origin failover/rotation, QR pairing invites, durable revocation outbox, and mobile web companion compatibility.

### Phase 9.4 — WSL Hosts & Ephemeral VMs
- [ ] **WSL:** distro catalog, boot-id & holder lifecycle, strict **no-boot policy** on stopped distros (only explicit connect/start/due automation boots), in-distro `harpia serve` deployment + stdio bridge, Windows↔WSL UNC path mapping, and journaled WSL project mover with rollback.
- [ ] **Ephemeral VMs:** `harpia.yaml` `environmentRecipes` (`create`/`suspend`/`resume`/`destroy`), write-ahead provisioning persistence, resume root-integrity checks, serialized cleanup, and SSH pairing attachment.

---

## Milestone 10 — Browser Automation (`crates/harpia-cdp`), Mobile Emulator & Computer Use

**Goal:** Full visual testing, browser automation, mobile emulator control, and OS GUI automation without Electron dependencies.

### Phase 10.1 — External Chromium CDP & Agentic Browser (`crates/harpia-cdp`)
- [ ] External Chromium/Chrome launcher & CDP controller (`chromiumoxide` / `tokio-tungstenite`) + loopback `CdpWsProxy` (Origin/Host DNS-rebinding guard + bearer token).
- [ ] Full agentic browser API: AX/DOM/delta snapshots (with password masking), click/hover/drag/scroll/fill/type/keypress/upload, navigation, screenshots/full-page/PDF, `eval`, `find`, `highlight`, cross-site iframe hit-testing, JS dialogs, cookies/storage (plus Chromium/Firefox/Safari import), viewport/mobile emulation, geolocation/offline/headers/credentials, network intercept, HAR capture, console & network logs.
- [ ] Multi-lane CDP `Page.screencastFrame` streaming into `packages/ui` browser tabs, in-page **Element Grab** picker (with React component metadata), session-scoped localhost self-signed cert trust, WebAuthn/passkey notifications, and isolated `doc-preview` scheme.
- [ ] Remote browser tunnels (multiplexed SOCKS5/HTTP-CONNECT with flow-control credits), desktop browser bridge for remote runtimes, and WebRTC `disable_non_proxied_udp` policy.
- [ ] Browser profiles & Chromium extensions support (unpacked/CRX, MV3 `declarativeNetRequest`, toolbar popups, side panel, context menus, native messaging).

### Phase 10.2 — Mobile Emulators
- [ ] Unified `EmulatorBridge` with per-worktree sessions, start leases, `tap`/`type`/`gesture`/`button`/`rotate`/`exec`/`ax`/`kill`/`shutdown`.
- [ ] **Android:** SDK/AVD discovery, `adb`, `scrcpy` v2.4 auto-deploy + H.264 stream + binary input/UHID keyboard, APK install/launch, permissions, `uiautomator` AX dump, `logcat`, and cross-worktree session persistence.
- [ ] **iOS:** `xcrun simctl` + detached helper, MJPEG stream, wedged-framebuffer auto-reboot, system edge gestures, US keyboard layout sync, and AX tree.

### Phase 10.3 — Computer Use (Cross-Platform GUI Automation)
- [ ] Sidecar/core engine: `capabilities`, `listApps`, `launchApp` (background default), `listWindows`, `getAppState` (AX snapshot + tree-diff baselines + scaled screenshots), `wait` polling, `click`/secondary/scroll/drag/type/hotkey/paste/`setValue`.
- [ ] Native platform bridges: **macOS** (`AXUIElement`, `ScreenCaptureKit`, `CGEvent`, TCC gates), **Linux** (AT-SPI 2.0 + Wayland/X11 capture), **Windows** (UIAutomation + Win32 P/Invoke + virtual desktop/hung-window checks).
- [ ] Safety guards: blocks password managers (`1password`, `bitwarden`, `dashlane`, `lastpass`, `nordpass`, `proton pass`) and dangerous OS shortcuts unless explicitly allowed.

---

## Milestone 11 — Complete App Shell, Settings Suite, OS Polish & v1.0 Release

**Goal:** Full daily-driver desktop polish across macOS, Windows, and Linux — every shell region, dashboard, status bar widget, settings pane, OS bridge, and signed installer.

### Phase 11.1 — App Shell, Navigation, Agent Dashboard & Status Bar
- [ ] Full App Shell: optional left App Rail, collapsible/resizable Left & Right Sidebars, custom titlebar (traffic-light padding, Back/Forward worktree history, `#titlebar-tabs` slot, pane expand, window controls), UI Zoom overlay, window materials & animated/video theme backgrounds, and clean shutdown checkpointing.
- [ ] **Agent Dashboard:** in-window companion drawer + IPC-synced Pop-Out Window, 4-bucket virtualized Kanban (`Needs You`, `Working`, `Done`, `Idle`), multi-facet filters, subagent folding, live terminal preview dialog, and "Reveal in workspace".
- [ ] **Complete Status Bar:** adaptive width-measured provider usage meters (13 providers + `UsageRosterPanel` account switcher), Plugin items, Caffeinate/keep-awake, Git Blame, WakaTime, Desktop Pet overlay, Resource Usage & live PTY manager popover (with orphan killer & disk space), Ports, SSH/Remote status, Floating Workspace launcher, Workspace Cleanup chip, pinned Attention Pill (resumes + updates), and right-click visibility customizer.
- [ ] Universal Command Palette (`Cmd+K`), Quick Open (`Cmd+P`), `Cmd+J` quick actions, Recent Tab Switcher (`Ctrl+Tab`), Workspace Kanban Drawer, Onboarding flow, Setup Guide, Contextual Tours, Feature Tips, and Feedback dialog with screenshot capture.

### Phase 11.2 — Complete Settings Suite (All Global & Per-Scope Panes)
- [ ] **AI Capabilities:** Agents, AI Memory, Global Rules, MCP Servers, AI Provider Accounts, Orchestration, Linear, Computer Use, Secrets & Vault (CLI Vault + Global Secrets + API Keys + OS Secret Shield), Voice.
- [ ] **Set Up:** Account, Onboarding Checklist, General (+ 4 sub-pages: Workspace Folder, Worktrees from Other Tools, Open In, Editor & Diffs), Workspace Cleanup, Integrations, Bots, Mobile.
- [ ] **Workflows:** Automations, Artifacts, Share Skills, Shared Links, Agent Session Search, Hour Tracking (WakaTime), Git & Source Control (+ AI Commit/PR & API Budget), Task Sources, Terminal (+ themes/sessions), Quick Commands, Browser (+ Passwords, Cookies, Extensions, Link Routing), Mobile Emulator, Floating Workspace.
- [ ] **Interface, Remote, Security & Advanced:** Appearance, Chat UI, Input & Editing, Notifications & Sounds, Shortcuts (live recorder + `keybindings.json`), Stats & Usage, SSH Hosts, Remote Servers & WSL Hosts, macOS Permissions, Privacy & Telemetry, Advanced (network/mirror, machine identity, uninstall, account deletion), Dev Tools, Experimental, Plugins, Per-Bot Settings, Project Settings Overview, Project Group Settings, and **Per-Project Hub** (9 sub-pages: `general`, `members`, `secrets`, `hooks`, `worktrees`, `hosts`, `agents`, `mcp`, `source-control`).

### Phase 11.3 — Platform-Native OS Bridges
- [ ] **macOS:** Carbon keyboard layout reader (non-QWERTY shortcuts), native `NSStatusItem` menu bar helper, `UNUserNotificationCenter` status probe, `proc_pid_rusage` physical footprint meter, `SOCKINFO_TCP` local socket owner verification, and fast interactive update scheduling.
- [ ] **Windows:** native Rust `harpia-agent-hook.exe` & `harpia-cli-launcher`, Focus Assist / Quiet Hours check, fail-closed Registry reader, DACL/SDDL & Credential Manager & breakaway job helpers.
- [ ] **Linux:** Wayland `ext_data_control_v1`/`zwlr_data_control_v1` clipboard helper (AppImage-safe, up to 16 MiB), tiling window mode support, and D-Bus Secret Service bus resolution.

### Phase 11.4 — Observability, Licensing & Signed Cross-Platform Releases
- [ ] Local OTel-style span tracer (Git/worktree/updater spans), event-loop/thread stall watchdog, redacted diagnostic bundle export, and `environment-doctor`.
- [ ] **Open Source Licenses screen** (`Settings → About → Open Source Licenses`) displaying `THIRD_PARTY_LICENSES.md` in alphabetical order, plus bundling `THIRD_PARTY_LICENSES.txt` in Tauri installer resources.
- [ ] Auto-updater with release channels/delays, active-agent/daemon install holds, remote server release policy, and signed cross-platform installers: macOS (`.dmg`, Apple Silicon & Intel, notarized), Windows (`.msi` / `.exe`), and Linux (`.AppImage`, `.deb`).
